/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  Zap, Radio, Terminal, Clock, Award,
  ExternalLink, Copy, Check, RefreshCw, AlertCircle,
  Settings2, CheckCircle2, ShieldAlert, Bell, Download
} from 'lucide-react';
import { nip19 } from 'nostr-tools';
import { toggleAuctionView } from './auctionView';
import bitcoinSoundUrl from '../src/TheButterZone-NostrAuction.wav';

interface Bid {
  id: string;
  pubkey: string;
  content: string;
  amountSats: number;
  createdAt: number;
  relayUrl: string;
}

interface RelayStatus {
  url: string;
  connected: boolean;
  eoseReceived: boolean;
  error?: string;
}

interface RawThreadEvent {
  ev: any;
  relayUrl: string;
}

const DEFAULT_TEST_NEVENT = "nevent1qgspnzhy9x60m7m66rg9c6rhcwev0k66ahllj72xst799l2sar8wy7sqyz00g9htar9cly8nu9pag5ydrnjtvf0lra7qar4ts4jauyyuh0cavmdttpz";
const DEFAULT_STARTING_BID = 250000;
const DEFAULT_TARGET_BLOCK = 977136;
const BLOCK_POLL_INTERVAL_MS = 60000; // every 60s
const BATCH_FLUSH_DELAY_MS = 120;
const RELAY_WATCHDOG_INTERVAL_MS = 5000;
const RELAY_HEARTBEAT_INTERVAL_MS = 30000;
const NIP65_FETCH_TIMEOUT_MS = 2500;
const MAX_NIP65_RELAYS = 12;

const DEFAULT_RELAYS = [
  "wss://relay.ditto.pub",
  "wss://relay.dreamith.to",
  "wss://relay.primal.net",
  "wss://relay.damus.io",
  "wss://nos.lol",
  "wss://bitcoiner.social",
  "wss://purplerelay.com",
  "wss://relay.cyberguy.fyi",
  "wss://nostr.bitcoiner.social",
];

// Built with String.raw so Python regexes, \r\n headers, \n JSONL lines, and \a bell stay intact.
const WITNESS_SCRIPT_BODY = String.raw`"""
NostrAuction lightweight zero-dependency stdlib terminal witness.

1. Monitors wss://mempool.space/api/v1/ws (with periodic REST tip checks & monotonic height guard).
2. Runs convergence REQ/EOSE backfill sweeps across DEFAULT_RELAYS + NIP-65 kind 10002 relays.
3. Maintains persistent live REQ streams with dynamic target updates so newly arriving bids print immediately.
4. Appends every seen bid event to a JSONL witness log and prints only newly seen bids.
5. On closing block, runs a final re-query convergence sweep, fetches the closing block timestamp, and locks winner/tie.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import re
import socket
import ssl
import struct
import sys
import threading
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from typing import Dict, Iterable, List, Optional, Set, Tuple
from urllib.parse import urlparse

DEFAULT_NEVENT = "nevent1qgspnzhy9x60m7m66rg9c6rhcwev0k66ahllj72xst799l2sar8wy7sqyz00g9htar9cly8nu9pag5ydrnjtvf0lra7qar4ts4jauyyuh0cavmdttpz"
DEFAULT_STARTING_BID = 250000
DEFAULT_TARGET_BLOCK = 977136

DEFAULT_RELAYS = [
    "wss://relay.ditto.pub",
    "wss://relay.dreamith.to",
    "wss://relay.primal.net",
    "wss://relay.damus.io",
    "wss://nos.lol",
    "wss://bitcoiner.social",
    "wss://purplerelay.com",
    "wss://relay.cyberguy.fyi",
    "wss://nostr.bitcoiner.social",
]

BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l"
BECH32_GEN = [0x3B6A57B2, 0x26508E6D, 0x1EA119FA, 0x3D4233DD, 0x2A1462B3]

NON_BID_CONTEXT_WORDS = {
    "block", "blocks", "height", "hash", "id", "ids",
    "note", "notes", "event", "events", "nevent", "note1", "npub", "npub1", "naddr", "nprofile",
    "tx", "txid", "year", "yr", "epoch", "version", "ver", "port", "channel",
}
UNIT_WORDS = {"btc", "sats", "sat", "satoshis", "satoshi", "k", "m"}


@dataclass(frozen=True)
class Bid:
    id: str
    pubkey: str
    content: str
    amount_sats: int
    created_at: int
    relay_url: str


def normalize_relay_url(raw: str) -> Optional[str]:
    trimmed = (raw or "").strip().rstrip("/")
    if not (trimmed.startswith("wss://") or trimmed.startswith("ws://")):
        return None
    return trimmed


def _bech32_polymod(values: List[int]) -> int:
    chk = 1
    for v in values:
        top = chk >> 25
        chk = ((chk & 0x1FFFFFF) << 5) ^ v
        for i in range(5):
            if (top >> i) & 1:
                chk ^= BECH32_GEN[i]
    return chk


def _bech32_hrp_expand(hrp: str) -> List[int]:
    return [ord(x) >> 5 for x in hrp] + [0] + [ord(x) & 31 for x in hrp]


def bech32_decode(bech: str) -> Tuple[Optional[str], Optional[List[int]]]:
    if any(ord(x) < 33 or ord(x) > 126 for x in bech):
        return None, None
    if bech.lower() != bech and bech.upper() != bech:
        return None, None
    bech = bech.lower()
    pos = bech.rfind("1")
    if pos < 1 or pos + 7 > len(bech):
        return None, None
    hrp = bech[:pos]
    data = []
    for ch in bech[pos + 1:]:
        idx = BECH32_CHARSET.find(ch)
        if idx == -1:
            return None, None
        data.append(idx)
    if _bech32_polymod(_bech32_hrp_expand(hrp) + data) != 1:
        return None, None
    return hrp, data[:-6]


def _convert_bits(data: List[int], from_bits: int, to_bits: int, pad: bool = False) -> Optional[List[int]]:
    acc = 0
    bits = 0
    ret: List[int] = []
    maxv = (1 << to_bits) - 1
    for value in data:
        if value < 0 or (value >> from_bits):
            return None
        acc = (acc << from_bits) | value
        bits += from_bits
        while bits >= to_bits:
            bits -= to_bits
            ret.append((acc >> bits) & maxv)
    if pad:
        if bits:
            ret.append((acc << (to_bits - bits)) & maxv)
    elif bits >= from_bits or ((acc << (to_bits - bits)) & maxv):
        return None
    return ret


def npub_encode(hex_pubkey: str) -> str:
    raw = bytes.fromhex(hex_pubkey.lower())
    data = _convert_bits(list(raw), 8, 5, pad=True) or []
    chk = _bech32_polymod(_bech32_hrp_expand("npub") + data + [0, 0, 0, 0, 0, 0]) ^ 1
    checksum = [(chk >> (5 * (5 - i))) & 31 for i in range(6)]
    return "npub1" + "".join(BECH32_CHARSET[d] for d in data + checksum)


def decode_nevent_details(raw_input: str) -> Dict[str, object]:
    trimmed = (raw_input or "").strip()
    if re.fullmatch(r"[0-9a-fA-F]{64}", trimmed):
        return {"id": trimmed.lower(), "relays": [], "author": ""}
    if trimmed.startswith(("nevent1", "note1")):
        hrp, data = bech32_decode(trimmed)
        if hrp and data is not None:
            payload = bytes(_convert_bits(data, 5, 8, pad=False) or [])
            if hrp == "note" and len(payload) == 32:
                return {"id": payload.hex(), "relays": [], "author": ""}
            if hrp == "nevent":
                event_id = ""
                author = ""
                relays: List[str] = []
                idx = 0
                while idx + 2 <= len(payload):
                    tlv_type = payload[idx]
                    tlv_len = payload[idx + 1]
                    idx += 2
                    val = payload[idx:idx + tlv_len]
                    idx += tlv_len
                    if len(val) != tlv_len:
                        break
                    if tlv_type == 0 and tlv_len == 32:
                        event_id = val.hex()
                    elif tlv_type == 1:
                        relay_url = normalize_relay_url(val.decode("utf-8", errors="ignore"))
                        if relay_url:
                            relays.append(relay_url)
                    elif tlv_type == 2 and tlv_len == 32:
                        author = val.hex()
                return {"id": event_id, "relays": relays, "author": author}
    return {"id": "", "relays": [], "author": ""}


class StdlibWebSocket:
    def __init__(self, url: str, timeout: float = 8.0) -> None:
        self.url = url
        self.timeout = timeout
        self.sock: Optional[socket.socket] = None
        self.closed = False
        self._lock = threading.Lock()

    def connect(self) -> None:
        parsed = urlparse(self.url)
        host = parsed.hostname
        if not host:
            raise ValueError(f"Invalid WebSocket URL: {self.url}")
        is_tls = parsed.scheme == "wss"
        port = parsed.port or (443 if is_tls else 80)
        path = parsed.path or "/"
        if parsed.query:
            path = f"{path}?{parsed.query}"

        raw_sock = socket.create_connection((host, port), timeout=self.timeout)
        if is_tls:
            ctx = ssl.create_default_context()
            self.sock = ctx.wrap_socket(raw_sock, server_hostname=host)
        else:
            self.sock = raw_sock
        self.sock.settimeout(self.timeout)

        key = base64.b64encode(os.urandom(16)).decode("ascii")
        req = (
            f"GET {path} HTTP/1.1\r\n"
            f"Host: {host}:{port}\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            "Sec-WebSocket-Version: 13\r\n\r\n"
        ).encode("ascii")
        self.sock.sendall(req)

        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise ConnectionError(f"Handshake EOF from {self.url}")
            buf += chunk
        status_line = buf.split(b"\r\n\r\n", 1)[0].decode("latin1").splitlines()[0]
        if " 101 " not in status_line:
            raise ConnectionError(f"Handshake failed for {self.url}: {status_line}")

    def _send_frame(self, opcode: int, payload: bytes) -> None:
        if self.closed or not self.sock:
            return
        mask = os.urandom(4)
        masked = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        header = bytearray([0x80 | (opcode & 0x0F)])
        length = len(payload)
        if length < 126:
            header.append(0x80 | length)
        elif length < 65536:
            header.append(0x80 | 126)
            header.extend(struct.pack("!H", length))
        else:
            header.append(0x80 | 127)
            header.extend(struct.pack("!Q", length))
        header.extend(mask)
        with self._lock:
            if not self.closed and self.sock:
                self.sock.sendall(bytes(header) + masked)

    def send_json(self, obj: object) -> None:
        self._send_frame(0x1, json.dumps(obj, separators=(",", ":")).encode("utf-8"))

    def _recv_exact(self, n: int) -> Optional[bytes]:
        assert self.sock is not None
        out = bytearray()
        while len(out) < n:
            chunk = self.sock.recv(n - len(out))
            if not chunk:
                return None
            out.extend(chunk)
        return bytes(out)

    def recv_text(self) -> Optional[str]:
        fragments: List[bytes] = []
        while True:
            if self.closed or not self.sock:
                return None
            try:
                hdr = self._recv_exact(2)
            except socket.timeout:
                return None
            except OSError:
                return None
            if not hdr:
                return None

            fin = bool(hdr[0] & 0x80)
            opcode = hdr[0] & 0x0F
            masked = bool(hdr[1] & 0x80)
            length = hdr[1] & 0x7F

            if length == 126:
                ext = self._recv_exact(2)
                if not ext:
                    return None
                length = struct.unpack("!H", ext)[0]
            elif length == 127:
                ext = self._recv_exact(8)
                if not ext:
                    return None
                length = struct.unpack("!Q", ext)[0]

            mask_key = self._recv_exact(4) if masked else None
            if masked and not mask_key:
                return None
            payload = self._recv_exact(length) if length > 0 else b""
            if length > 0 and payload is None:
                return None
            if masked and mask_key:
                payload = bytes(b ^ mask_key[i % 4] for i, b in enumerate(payload))

            if opcode == 0x8:
                try:
                    self._send_frame(0x8, b"")
                except OSError:
                    pass
                return None
            if opcode == 0x9:
                try:
                    self._send_frame(0xA, payload)
                except OSError:
                    pass
                continue
            if opcode == 0xA:
                continue
            if opcode in (0x1, 0x0):
                fragments.append(payload)
                if fin:
                    return b"".join(fragments).decode("utf-8", errors="replace")

    def close(self) -> None:
        with self._lock:
            self.closed = True
            if self.sock:
                try:
                    self._send_frame(0x8, b"")
                except OSError:
                    pass
                try:
                    self.sock.close()
                except OSError:
                    pass
                self.sock = None


def parse_decimal_with_mixed_separators(raw: str) -> Optional[float]:
    cleaned = re.sub(r"\s+", "", (raw or "").strip())
    if not cleaned:
        return None
    has_comma = "," in cleaned
    has_dot = "." in cleaned
    normalized = cleaned
    if has_comma and has_dot:
        if cleaned.rfind(",") > cleaned.rfind("."):
            normalized = cleaned.replace(".", "").replace(",", ".")
        else:
            normalized = cleaned.replace(",", "")
    elif has_comma:
        parts = cleaned.split(",")
        if len(parts) == 2 and 1 <= len(parts[1]) <= 2 and len(parts[0]) <= 3:
            normalized = f"{parts[0]}.{parts[1]}"
        elif re.fullmatch(r"\d{1,3}(?:,\d{3})+", cleaned):
            normalized = cleaned.replace(",", "")
        else:
            normalized = cleaned.replace(",", ".")
    elif has_dot:
        if re.fullmatch(r"\d{1,3}(?:\.\d{3})+", cleaned):
            normalized = cleaned.replace(".", "")
    try:
        val = float(normalized)
    except ValueError:
        return None
    return val if (val == val and abs(val) != float("inf")) else None


def parse_bid_token_to_sats(raw_num: str, unit: str) -> Optional[int]:
    if not raw_num or raw_num.startswith("+"):
        return None
    if unit == "btc":
        btc = parse_decimal_with_mixed_separators(raw_num)
        if btc is None or not (0 < btc < 21_000_000):
            return None
        return round(btc * 100_000_000)
    if unit in {"sats", "sat", "satoshi", "satoshis"}:
        sats = parse_decimal_with_mixed_separators(raw_num)
        if sats is None or sats <= 0 or not sats.is_integer():
            return None
        return int(sats)
    if unit in {"k", "m"}:
        mult = 1_000_000 if unit == "m" else 1_000
        num = parse_decimal_with_mixed_separators(raw_num)
        if num is None or not (num > 0):
            return None
        return round(num * mult)

    trimmed = raw_num.strip()
    if re.fullmatch(r"\d{1,3}(?:,\d{3})+", trimmed):
        return int(trimmed.replace(",", ""))
    if re.fullmatch(r"\d{1,3}(?:\.\d{3})+", trimmed):
        return int(trimmed.replace(".", ""))
    if "," not in trimmed and "." not in trimmed:
        val = int(trimmed, 10)
        return val if val >= 0 else None
    dec = parse_decimal_with_mixed_separators(trimmed)
    if dec is not None and 0 < dec < 1:
        return round(dec * 100_000_000)
    return None


def is_non_bid_context(text: str, start: int, end: int, raw_token: str) -> bool:
    if raw_token.startswith("+") or any(c in raw_token for c in (" ", "_", "'")):
        return True
    before = text[:start]
    after = text[end:]
    if before.endswith("#") or re.search(r"[a-z0-9]$", before):
        return True
    glued_after = re.match(r"^([a-z]+)", after)
    if glued_after and glued_after.group(1) not in UNIT_WORDS:
        return True
    prev_word = re.search(r"([a-z0-9]+)\s*[:=#-]?\s*$", before)
    if prev_word and prev_word.group(1) in NON_BID_CONTEXT_WORDS:
        return True
    next_word = re.match(r"^\s*[:=#-]?\s*([a-z0-9]+)", after)
    if next_word and next_word.group(1) in NON_BID_CONTEXT_WORDS and next_word.group(1) not in UNIT_WORDS:
        return True
    return False


def extract_sats_from_text(text: str, starting_bid_sats: int = 0) -> Optional[int]:
    if not text:
        return None
    sanitized = text.lower()
    sanitized = re.sub(r"https?://\S+", " ", sanitized)
    sanitized = re.sub(r"\b(?:nevent1|note1|npub1|nprofile1|naddr1)[023456789acdefghjklmnpqrstuvwxyz]+\b", " ", sanitized)
    sanitized = re.sub(r"\b[0-9a-f]{16,}\b", " ", sanitized)

    candidates: List[int] = []
    pattern = re.compile(r"([+]?\d+(?:[.,]\d+)*)\s*(btc|satoshis?|sats?|k|m)?(?![a-z0-9_])")
    for m in pattern.finditer(sanitized):
        raw_num = m.group(1)
        unit = m.group(2) or ""
        if is_non_bid_context(sanitized, m.start(), m.end(), raw_num):
            continue
        amt = parse_bid_token_to_sats(raw_num, unit)
        if amt is not None:
            candidates.append(amt)

    qualifying = [a for a in candidates if a >= starting_bid_sats]
    return max(qualifying) if qualifying else None


def resolve_top_bids(
    candidates: Iterable[Bid],
    starting_bid_sats: int,
    max_created_at: Optional[int] = None,
) -> Tuple[Optional[Bid], List[Bid], Optional[int]]:
    qualifying = [
        b for b in candidates
        if b.amount_sats >= starting_bid_sats
        and (max_created_at is None or b.created_at <= max_created_at)
    ]
    if not qualifying:
        return None, [], None
    max_amount = max(b.amount_sats for b in qualifying)
    at_max = [b for b in qualifying if b.amount_sats == max_amount]

    best_by_pubkey: Dict[str, Bid] = {}
    for b in at_max:
        key = b.pubkey.strip().lower() or b.id
        existing = best_by_pubkey.get(key)
        if (
            existing is None
            or b.created_at < existing.created_at
            or (b.created_at == existing.created_at and b.id < existing.id)
        ):
            best_by_pubkey[key] = b

    distinct = sorted(best_by_pubkey.values(), key=lambda b: (b.created_at, b.id))
    if len(distinct) > 1:
        return None, distinct, max_amount
    return distinct[0], [], max_amount


def http_get_text(url: str, timeout: float = 10.0) -> Optional[str]:
    req = urllib.request.Request(url, headers={"User-Agent": "NostrAuction-Witness/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.read().decode("utf-8", errors="replace").strip()
    except (urllib.error.URLError, TimeoutError, OSError):
        return None


def fetch_block_timestamp(height: int) -> Optional[int]:
    block_hash = http_get_text(f"https://mempool.space/api/block-height/{height}")
    if not block_hash:
        return None
    raw = http_get_text(f"https://mempool.space/api/block/{block_hash}")
    if not raw:
        return None
    try:
        ts = json.loads(raw).get("timestamp")
        return int(ts) if isinstance(ts, (int, float)) else None
    except json.JSONDecodeError:
        return None


def fetch_nip65_relays(author_pubkey: str, seed_relays: List[str], timeout: float = 3.0) -> List[str]:
    author = (author_pubkey or "").strip().lower()
    if not re.fullmatch(r"[0-9a-f]{64}", author) or not seed_relays:
        return []

    lock = threading.Lock()
    newest: Optional[dict] = None
    done = threading.Event()
    sockets: List[StdlibWebSocket] = []
    remaining = len(seed_relays)
    deadline = time.monotonic() + timeout

    def query_relay(url: str) -> None:
        nonlocal newest, remaining
        sub_id = f"nip65_{os.urandom(4).hex()}"
        per_call_timeout = max(0.25, min(timeout, deadline - time.monotonic()))
        ws = StdlibWebSocket(url, timeout=per_call_timeout)
        with lock:
            sockets.append(ws)
        try:
            ws.connect()
            ws.send_json(["REQ", sub_id, {"kinds": [10002], "authors": [author], "limit": 1}])
            while time.monotonic() < deadline and not done.is_set():
                msg = ws.recv_text()
                if msg is None:
                    continue
                try:
                    data = json.loads(msg)
                except json.JSONDecodeError:
                    continue
                if not isinstance(data, list) or len(data) < 2:
                    continue
                if data[0] == "EVENT" and data[1] == sub_id and len(data) >= 3 and isinstance(data[2], dict):
                    ev = data[2]
                    if ev.get("kind") == 10002 and isinstance(ev.get("created_at"), int):
                        with lock:
                            if newest is None or ev["created_at"] > newest["created_at"]:
                                newest = ev
                elif data[0] == "EOSE" and data[1] == sub_id:
                    break
        except Exception:
            pass
        finally:
            ws.close()
            with lock:
                remaining -= 1
                if remaining <= 0:
                    done.set()

    for url in seed_relays:
        threading.Thread(target=query_relay, args=(url,), daemon=True).start()

    done.wait(timeout=timeout)
    done.set()
    with lock:
        for ws in list(sockets):
            ws.close()
        snapshot = newest

    if not snapshot or not isinstance(snapshot.get("tags"), list):
        return []

    discovered: List[str] = []
    for tag in snapshot["tags"]:
        if not isinstance(tag, list) or len(tag) < 2 or tag[0] != "r":
            continue
        marker = str(tag[2]).strip().lower() if len(tag) >= 3 and tag[2] else ""
        if marker == "read":
            continue
        norm = normalize_relay_url(str(tag[1]))
        if norm and norm not in discovered:
            discovered.append(norm)
            if len(discovered) >= 12:
                break
    return discovered


def _chunked(items: List[str], size: int) -> Iterable[List[str]]:
    for i in range(0, len(items), size):
        yield items[i:i + size]


def run_backfill_sweep(
    relays: List[str],
    root_ids: Set[str],
    author_pubkey: str,
    on_event: callable,
    known_targets: Optional[Set[str]] = None,
    queried_targets: Optional[Set[str]] = None,
    force_requery: bool = False,
    per_relay_timeout: float = 4.0,
    max_hops: int = 0,
    chunk_size: int = 80,
    max_seconds: float = 45.0,
) -> Set[str]:
    visited_targets: Set[str] = {x.lower() for x in root_ids if x}
    if known_targets:
        visited_targets.update(x.lower() for x in known_targets if x)

    # Non-forced sweeps resume from unqueried targets; closing sweeps re-query the full graph.
    already_queried: Set[str] = set() if force_requery else {x.lower() for x in (queried_targets or set()) if x}
    frontier: Set[str] = (
        set(visited_targets)
        if force_requery
        else ({x for x in visited_targets if x not in already_queried} or {x.lower() for x in root_ids if x})
    )

    pending_by_parent: Dict[str, List[Tuple[dict, str]]] = {}
    accepted_ids: Set[str] = set(visited_targets)
    lock = threading.Lock()
    sweep_start = time.monotonic()

    def attach_and_emit(ev: dict, relay_url: str, next_frontier: Set[str]) -> None:
        ev_id = str(ev.get("id", "")).lower()
        if not ev_id:
            return
        tags = ev.get("tags") if isinstance(ev.get("tags"), list) else []
        refs = [
            str(t[1]).lower()
            for t in tags
            if isinstance(t, list) and len(t) >= 2 and t[0] in ("e", "E") and t[1]
        ]
        accepted_ids.add(ev_id)
        on_event(ev, relay_url)

        for r in [ev_id] + refs:
            if r and r not in visited_targets and r not in already_queried:
                next_frontier.add(r)

        queued = pending_by_parent.pop(ev_id, None)
        if queued:
            for child_ev, child_relay in queued:
                attach_and_emit(child_ev, child_relay, next_frontier)

    hop = 0
    while frontier and (max_hops <= 0 or hop < max_hops) and (time.monotonic() - sweep_start) < max_seconds:
        hop += 1
        targets = sorted(frontier)
        frontier.clear()
        visited_targets.update(targets)
        already_queried.update(targets)
        next_frontier: Set[str] = set()
        include_author = hop == 1 and bool(author_pubkey)

        def sweep_relay(url: str, batch_targets: List[str], with_author: bool) -> None:
            sub_token = os.urandom(3).hex()
            ws = StdlibWebSocket(url, timeout=per_relay_timeout)
            try:
                ws.connect()
                for idx, chunk in enumerate(_chunked(batch_targets, max(1, chunk_size))):
                    ws.send_json(["REQ", f"e_{sub_token}_{idx}", {"kinds": [1, 1111], "#e": chunk, "limit": 500}])
                    ws.send_json(["REQ", f"E_{sub_token}_{idx}", {"kinds": [1, 1111], "#E": chunk, "limit": 500}])
                if with_author and author_pubkey:
                    ws.send_json(["REQ", f"a_{sub_token}", {"kinds": [1, 1111], "authors": [author_pubkey], "limit": 250}])

                deadline = min(time.monotonic() + per_relay_timeout, sweep_start + max_seconds)
                while time.monotonic() < deadline:
                    raw = ws.recv_text()
                    if raw is None:
                        continue
                    try:
                        data = json.loads(raw)
                    except json.JSONDecodeError:
                        continue
                    if not isinstance(data, list) or len(data) < 2:
                        continue
                    if data[0] == "EOSE" and data[1] == f"a_{sub_token}":
                        continue
                    if data[0] == "EOSE":
                        break
                    if data[0] == "EVENT" and len(data) >= 3 and isinstance(data[2], dict):
                        ev = data[2]
                        ev_id = str(ev.get("id", "")).lower()
                        if not ev_id:
                            continue
                        tags = ev.get("tags") if isinstance(ev.get("tags"), list) else []
                        refs = [
                            str(t[1]).lower()
                            for t in tags
                            if isinstance(t, list) and len(t) >= 2 and t[0] in ("e", "E") and t[1]
                        ]
                        with lock:
                            belongs = ev_id in accepted_ids or any(r in accepted_ids for r in refs)
                            if belongs:
                                attach_and_emit(ev, url, next_frontier)
                            elif refs:
                                for r in refs:
                                    bucket = pending_by_parent.setdefault(r, [])
                                    if not any(existing_ev.get("id", "").lower() == ev_id for existing_ev, _ in bucket):
                                        bucket.append((ev, url))
            except Exception:
                pass
            finally:
                ws.close()

        threads = [
            threading.Thread(target=sweep_relay, args=(url, targets, include_author), daemon=True)
            for url in relays
        ]
        for t in threads:
            t.start()
        for t in threads:
            remaining_budget = max(0.1, (sweep_start + max_seconds) - time.monotonic())
            t.join(timeout=min(per_relay_timeout + 1.0, remaining_budget))

        frontier = {x for x in next_frontier if x not in already_queried}

    if queried_targets is not None:
        queried_targets.update(already_queried)

    return accepted_ids


def run_live_relay_stream(
    relays: List[str],
    root_ids: Set[str],
    author_pubkey: str,
    on_event: callable,
    stop_event: threading.Event,
    known_targets_ref: Dict[str, Set[str]],
    targets_lock: threading.Lock,
    active_sockets: List[StdlibWebSocket],
    sockets_lock: threading.Lock,
) -> None:
    pending_by_parent: Dict[str, List[Tuple[dict, str]]] = {}

    def flush_pending_children(parent_id: str, known: Set[str], to_emit: List[Tuple[dict, str]]) -> None:
        queued = pending_by_parent.pop(parent_id, None)
        if not queued:
            return
        for child_ev, child_relay in queued:
            child_id = str(child_ev.get("id", "")).lower()
            if not child_id or child_id in known:
                continue
            known.add(child_id)
            child_tags = child_ev.get("tags") if isinstance(child_ev.get("tags"), list) else []
            for t in child_tags:
                if isinstance(t, list) and len(t) >= 2 and t[0] in ("e", "E") and t[1]:
                    known.add(str(t[1]).lower())
            to_emit.append((child_ev, child_relay))
            flush_pending_children(child_id, known, to_emit)

    def stream_relay(url: str) -> None:
        backoff = 1.0
        while not stop_event.is_set():
            sub_token = os.urandom(3).hex()
            ws = StdlibWebSocket(url, timeout=10.0)
            try:
                ws.connect()
                backoff = 1.0
                with sockets_lock:
                    if stop_event.is_set():
                        ws.close()
                        return
                    active_sockets.append(ws)
                with targets_lock:
                    targets = sorted((known_targets_ref.get("ids") or set()) | set(root_ids))
                subscribed_count = len(targets)
                for idx, chunk in enumerate(_chunked(targets, 80)):
                    ws.send_json(["REQ", f"live_e_{sub_token}_{idx}", {"kinds": [1, 1111], "#e": chunk}])
                    ws.send_json(["REQ", f"live_E_{sub_token}_{idx}", {"kinds": [1, 1111], "#E": chunk}])
                if author_pubkey:
                    ws.send_json(["REQ", f"live_a_{sub_token}", {"kinds": [1, 1111], "authors": [author_pubkey]}])

                last_resub = time.monotonic()
                while not stop_event.is_set():
                    raw = ws.recv_text()
                    if raw is not None:
                        try:
                            data = json.loads(raw)
                        except json.JSONDecodeError:
                            data = None
                        if isinstance(data, list) and len(data) >= 3 and data[0] == "EVENT" and isinstance(data[2], dict):
                            ev = data[2]
                            ev_id = str(ev.get("id", "")).lower()
                            tags = ev.get("tags") if isinstance(ev.get("tags"), list) else []
                            refs = [
                                str(t[1]).lower()
                                for t in tags
                                if isinstance(t, list) and len(t) >= 2 and t[0] in ("e", "E") and t[1]
                            ]
                            to_emit: List[Tuple[dict, str]] = []
                            with targets_lock:
                                known = known_targets_ref.setdefault("ids", set(root_ids))
                                known.update(root_ids)
                                belongs = bool(ev_id) and (ev_id in known or any(r in known for r in refs))
                                if belongs:
                                    known.add(ev_id)
                                    for r in refs:
                                        if r:
                                            known.add(r)
                                    to_emit.append((ev, url))
                                    flush_pending_children(ev_id, known, to_emit)
                                elif ev_id and refs:
                                    for r in refs:
                                        bucket = pending_by_parent.setdefault(r, [])
                                        if not any(existing.get("id", "").lower() == ev_id for existing, _ in bucket):
                                            bucket.append((ev, url))
                            for emit_ev, emit_relay in to_emit:
                                on_event(emit_ev, emit_relay)

                    with targets_lock:
                        targets = sorted((known_targets_ref.get("ids") or set()) | set(root_ids))
                    if len(targets) != subscribed_count or (time.monotonic() - last_resub) >= 15.0:
                        last_resub = time.monotonic()
                        subscribed_count = len(targets)
                        for idx, chunk in enumerate(_chunked(targets, 80)):
                            ws.send_json(["REQ", f"live_e_{sub_token}_{idx}", {"kinds": [1, 1111], "#e": chunk}])
                            ws.send_json(["REQ", f"live_E_{sub_token}_{idx}", {"kinds": [1, 1111], "#E": chunk}])
            except Exception:
                pass
            finally:
                ws.close()
                with sockets_lock:
                    if ws in active_sockets:
                        active_sockets.remove(ws)

            if not stop_event.is_set():
                stop_event.wait(timeout=backoff)
                backoff = min(backoff * 2.0, 30.0)

    for url in relays:
        threading.Thread(target=stream_relay, args=(url,), daemon=True).start()


def main() -> int:
    parser = argparse.ArgumentParser(description="NostrAuction lightweight stdlib witness")
    parser.add_argument("--nevent", default=DEFAULT_NEVENT, help="Auction nevent, note1, or 64-hex event ID")
    parser.add_argument("--anchor", default="", help="Optional secondary anchor nevent/note/ID")
    parser.add_argument("--start", type=int, default=DEFAULT_STARTING_BID, help="Starting bid in sats")
    parser.add_argument("--block", type=int, default=DEFAULT_TARGET_BLOCK, help="Closing block height")
    parser.add_argument("--poll-seconds", type=int, default=120, help="Periodic backfill sweep interval (0 = startup & close only)")
    parser.add_argument("--log", default="nostrauction_bids.jsonl", help="Append-only JSONL witness log path")
    parser.add_argument("--relay", action="append", default=[], help="Additional relay URL (repeatable)")
    parser.add_argument("--no-nip65", action="store_true", help="Skip NIP-65 kind 10002 discovery")
    parser.add_argument("--max-hops", type=int, default=0, help="Max reply-chain hops per sweep (0 = until convergence)")
    parser.add_argument("--sweep-budget", type=float, default=45.0, help="Max seconds per backfill sweep")
    parser.add_argument("--no-bell", action="store_true", help="Disable terminal bell on closing block")
    args = parser.parse_args()

    primary = decode_nevent_details(args.nevent)
    secondary = decode_nevent_details(args.anchor) if args.anchor.strip() else {"id": "", "relays": [], "author": ""}
    root_ids: Set[str] = {x for x in (primary["id"], secondary["id"]) if isinstance(x, str) and x}
    if not root_ids:
        print("ERROR: Could not decode a valid event ID from --nevent", file=sys.stderr)
        return 2

    author_pubkey = str(primary["author"] or secondary["author"] or "").lower()
    seed_relays: List[str] = []
    for u in list(primary["relays"]) + list(secondary["relays"]) + list(args.relay) + DEFAULT_RELAYS:
        norm = normalize_relay_url(str(u))
        if norm and norm not in seed_relays:
            seed_relays.append(norm)

    nip65_relays: List[str] = []
    if not args.no_nip65 and author_pubkey:
        print(f"[nip65] Querying kind 10002 for {author_pubkey[:12]}...", flush=True)
        nip65_relays = fetch_nip65_relays(author_pubkey, seed_relays)
        if nip65_relays:
            print(f"[nip65] Discovered {len(nip65_relays)} relays: {', '.join(nip65_relays)}", flush=True)

    relays = list(dict.fromkeys(seed_relays + nip65_relays))

    state_lock = threading.Lock()
    targets_lock = threading.Lock()
    sockets_lock = threading.Lock()
    stop_event = threading.Event()
    locked_event = threading.Event()

    bids_by_id: Dict[str, Bid] = {}
    seen_event_ids: Set[str] = set()
    known_targets_ref: Dict[str, Set[str]] = {"ids": set(root_ids)}
    queried_targets: Set[str] = set()
    best_height: Optional[int] = None
    active_relay_sockets: List[StdlibWebSocket] = []
    active_mempool_ws: List[StdlibWebSocket] = []

    tip_str = http_get_text("https://mempool.space/api/blocks/tip/height")
    if tip_str and tip_str.isdigit():
        best_height = int(tip_str)
    was_live_before_close = best_height is None or best_height < args.block

    print(f"[auction] roots={sorted(root_ids)} start={args.start:,} sats closing_block={args.block:,}")
    print(f"[auction] tip={best_height} was_live_before_close={was_live_before_close} relays={len(relays)} log={args.log}")

    def record_event(ev: dict, relay_url: str, announce_new: bool = True) -> None:
        ev_id = str(ev.get("id", "")).lower()
        pubkey = str(ev.get("pubkey", "")).lower()
        content = ev.get("content")
        created_at = ev.get("created_at")
        if not ev_id or ev_id in root_ids or not pubkey or not isinstance(content, str) or not isinstance(created_at, int):
            return

        amount = extract_sats_from_text(content, args.start)
        if amount is None:
            return

        bid = Bid(
            id=ev_id,
            pubkey=pubkey,
            content=content,
            amount_sats=amount,
            created_at=created_at,
            relay_url=relay_url,
        )

        with state_lock:
            is_new = ev_id not in seen_event_ids
            seen_event_ids.add(ev_id)
            if ev_id not in bids_by_id or bid.created_at < bids_by_id[ev_id].created_at:
                bids_by_id[ev_id] = bid
            if is_new:
                log_dir = os.path.dirname(args.log)
                if log_dir:
                    os.makedirs(log_dir, exist_ok=True)
                with open(args.log, "a", encoding="utf-8") as fh:
                    fh.write(json.dumps({
                        "witnessed_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                        "relay": relay_url,
                        "bid": {
                            "id": bid.id,
                            "pubkey": bid.pubkey,
                            "amount_sats": bid.amount_sats,
                            "created_at": bid.created_at,
                            "content": bid.content,
                        },
                    }) + "\n")
                if announce_new:
                    print(f"[bid] {amount:>12,} sats | {npub_encode(pubkey)[:16]}... | {relay_url} | {content[:80]!r}", flush=True)

    def close_all_sockets() -> None:
        with sockets_lock:
            for ws in list(active_relay_sockets):
                ws.close()
            for ws in list(active_mempool_ws):
                ws.close()

    def lock_auction(height: int, observed_ts: Optional[int]) -> None:
        if locked_event.is_set():
            return
        locked_event.set()
        witnessed_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())

        print(f"\n[close] Block {height:,} reached — running final ingestion sweep across {len(relays)} relays...", flush=True)
        with targets_lock:
            known_snapshot = set(known_targets_ref.get("ids") or root_ids)
        final_targets = run_backfill_sweep(
            relays,
            root_ids,
            author_pubkey,
            lambda ev, u: record_event(ev, u, announce_new=True),
            known_targets=known_snapshot,
            queried_targets=queried_targets,
            force_requery=True,
            max_hops=args.max_hops,
            max_seconds=args.sweep_budget,
        )
        with targets_lock:
            known_targets_ref["ids"] = final_targets

        ts = observed_ts if observed_ts is not None else fetch_block_timestamp(height)
        with state_lock:
            snapshot = list(bids_by_id.values())

        winner, tied, top_amt = resolve_top_bids(snapshot, args.start, ts)
        print("=" * 64)
        print(f"LOCKED AT BLOCK {height:,} (target {args.block:,})")
        if ts is not None:
            print(f"Block timestamp: {ts} ({time.strftime('%Y-%m-%d %H:%M:%S UTC', time.gmtime(ts))})")
        print(f"Witnessed arrival: {witnessed_iso}")
        if not was_live_before_close:
            print("WARNING: Closing block was already at/above tip at startup (not live-witnessed).")
        if tied and top_amt is not None:
            print(f"RESULT: TIE at {top_amt:,} sats ({len(tied)} bidders)")
            for i, b in enumerate(tied, 1):
                print(f"  {i}. {npub_encode(b.pubkey)} (note {b.id[:16]}...)")
        elif winner:
            print(f"RESULT: WINNER {npub_encode(winner.pubkey)} — {winner.amount_sats:,} sats (note {winner.id[:16]}...)")
        else:
            print("RESULT: No qualifying bids.")
        print("=" * 64, flush=True)
        if not args.no_bell:
            sys.stdout.write("\a")
            sys.stdout.flush()
        stop_event.set()
        close_all_sockets()

    def check_rest_tip_and_lock() -> bool:
        nonlocal best_height
        tip = http_get_text("https://mempool.space/api/blocks/tip/height")
        if tip and tip.isdigit():
            h = int(tip)
            with state_lock:
                if best_height is None or h > best_height:
                    best_height = h
                current_best = best_height
            if current_best >= args.block:
                lock_auction(current_best, None)
                return True
        return False

    print("[backfill] Loading existing bids across relays...", flush=True)
    initial_targets = run_backfill_sweep(
        relays,
        root_ids,
        author_pubkey,
        lambda ev, u: record_event(ev, u, announce_new=True),
        queried_targets=queried_targets,
        max_hops=args.max_hops,
        max_seconds=args.sweep_budget,
    )
    with targets_lock:
        known_targets_ref["ids"] = initial_targets

    if check_rest_tip_and_lock():
        return 0

    print(f"[live] Streaming incoming bids across {len(relays)} relays...", flush=True)
    run_live_relay_stream(
        relays,
        root_ids,
        author_pubkey,
        lambda ev, u: record_event(ev, u, announce_new=True),
        stop_event,
        known_targets_ref,
        targets_lock,
        active_relay_sockets,
        sockets_lock,
    )

    def mempool_worker() -> None:
        nonlocal best_height
        backoff = 1.0
        while not stop_event.is_set() and not locked_event.is_set():
            ws = StdlibWebSocket("wss://mempool.space/api/v1/ws", timeout=15.0)
            try:
                ws.connect()
                with sockets_lock:
                    if stop_event.is_set() or locked_event.is_set():
                        ws.close()
                        return
                    active_mempool_ws[:] = [ws]
                backoff = 1.0
                ws.send_json({"action": "want", "data": ["blocks"]})
                while not stop_event.is_set() and not locked_event.is_set():
                    raw = ws.recv_text()
                    if raw is None:
                        continue
                    try:
                        msg = json.loads(raw)
                    except json.JSONDecodeError:
                        continue
                    block_obj = None
                    if isinstance(msg, dict):
                        if isinstance(msg.get("block"), dict):
                            block_obj = msg["block"]
                        elif isinstance(msg.get("blocks"), list) and msg["blocks"] and isinstance(msg["blocks"][0], dict):
                            block_obj = msg["blocks"][0]
                    if block_obj and isinstance(block_obj.get("height"), int):
                        h = block_obj["height"]
                        ts = block_obj.get("timestamp")
                        with state_lock:
                            if best_height is not None and h <= best_height:
                                continue
                            best_height = h
                        print(f"[mempool-ws] new tip {h:,}", flush=True)
                        if h >= args.block:
                            lock_auction(h, int(ts) if isinstance(ts, (int, float)) else None)
                            return
            except Exception:
                if check_rest_tip_and_lock():
                    return
            finally:
                ws.close()
                with sockets_lock:
                    if ws in active_mempool_ws:
                        active_mempool_ws.remove(ws)

            if not stop_event.is_set() and not locked_event.is_set():
                stop_event.wait(timeout=backoff)
                backoff = min(backoff * 2.0, 30.0)

    threading.Thread(target=mempool_worker, daemon=True).start()

    try:
        next_sweep = time.monotonic() + max(1, args.poll_seconds)
        next_tip_check = time.monotonic() + 15.0
        while not stop_event.is_set():
            time.sleep(0.5)
            now = time.monotonic()
            if not locked_event.is_set() and now >= next_tip_check:
                next_tip_check = now + 15.0
                if check_rest_tip_and_lock():
                    break
            if args.poll_seconds > 0 and not locked_event.is_set() and now >= next_sweep:
                next_sweep = now + args.poll_seconds
                with targets_lock:
                    known_snapshot = set(known_targets_ref.get("ids") or root_ids)
                updated_targets = run_backfill_sweep(
                    relays,
                    root_ids,
                    author_pubkey,
                    lambda ev, u: record_event(ev, u, announce_new=True),
                    known_targets=known_snapshot,
                    queried_targets=queried_targets,
                    max_hops=args.max_hops,
                    max_seconds=args.sweep_budget,
                )
                with targets_lock:
                    known_targets_ref["ids"] = updated_targets
                if check_rest_tip_and_lock():
                    break
    except KeyboardInterrupt:
        print("\n[exit] Interrupted by user.")
        stop_event.set()
        close_all_sockets()
        return 130

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
`;

function shellQuote(raw: string): string {
  return `'${String(raw).replace(/'/g, `'\\''`)}'`;
}

function buildWitnessScriptSource(params: {
  nevent: string;
  startingBid: number;
  targetBlock: number;
  relays: string[];
}): string {
  const safeRelays = Array.from(
    new Set(
      params.relays
        .map(normalizeRelayUrl)
        .filter((u): u is string => Boolean(u))
    )
  );
  const relaysPython = safeRelays.map(r => `    ${JSON.stringify(r)},`).join('\n');
  const bakedDefaults = [
    `DEFAULT_NEVENT = ${JSON.stringify(params.nevent.trim())}`,
    `DEFAULT_STARTING_BID = ${Math.max(0, Math.floor(params.startingBid))}`,
    `DEFAULT_TARGET_BLOCK = ${Math.max(0, Math.floor(params.targetBlock))}`,
    '',
    'DEFAULT_RELAYS = [',
    relaysPython,
    ']',
    '',
    'BECH32_CHARSET =',
  ].join('\n');

  const bodyWithDefaults = WITNESS_SCRIPT_BODY.includes('BECH32_CHARSET =')
    ? WITNESS_SCRIPT_BODY.replace('BECH32_CHARSET =', bakedDefaults)
    : `${bakedDefaults.replace('\n\nBECH32_CHARSET =', '')}\n${WITNESS_SCRIPT_BODY}`;

  return ['#!/usr/bin/env python3', bodyWithDefaults].join('\n');
}

function normalizeRelayUrl(raw: string): string | null {
  const trimmed = (raw || '').trim().replace(/\/+$/, '');
  if (!trimmed.startsWith('wss://') && !trimmed.startsWith('ws://')) return null;
  return trimmed;
}

function ensureMapRef<K, V>(refObj: { current: Map<K, V> | null | undefined } | null | undefined): Map<K, V> {
  if (refObj && typeof refObj === 'object') {
    if (!(refObj.current instanceof Map)) {
      refObj.current = new Map<K, V>();
    }
    return refObj.current;
  }
  return new Map<K, V>();
}

function ensureArrayRef<T>(refObj: { current: T[] | null | undefined } | null | undefined): T[] {
  if (refObj && typeof refObj === 'object') {
    if (!Array.isArray(refObj.current)) {
      refObj.current = [];
    }
    return refObj.current;
  }
  return [];
}

function ensureSetRef<T>(refObj: { current: Set<T> | null | undefined } | null | undefined): Set<T> {
  if (refObj && typeof refObj === 'object') {
    if (!(refObj.current instanceof Set)) {
      refObj.current = new Set<T>();
    }
    return refObj.current;
  }
  return new Set<T>();
}

function isTabForegroundFocused(): boolean {
  if (typeof document === 'undefined') return true;
  if (document.visibilityState !== 'visible') return false;
  if (typeof document.hasFocus === 'function') {
    return document.hasFocus();
  }
  return true;
}

function extractEventRefTags(ev: any): string[] {
  const refs: string[] = [];
  if (ev && Array.isArray(ev.tags)) {
    for (const tag of ev.tags) {
      if ((tag[0] === 'e' || tag[0] === 'E') && tag[1]) {
        refs.push(tag[1].toLowerCase());
      }
    }
  }
  return Array.from(new Set(refs));
}

function decodeNeventDetails(input: string): { id: string; relays: string[]; author: string } {
  const trimmed = input.trim();
  if (trimmed.startsWith('nevent1')) {
    const decoded = nip19.decode(trimmed);
    if (decoded.type === 'nevent') {
      return {
        id: decoded.data.id.toLowerCase(),
        relays: decoded.data.relays || [],
        author: decoded.data.author ? decoded.data.author.toLowerCase() : '',
      };
    }
  } else if (trimmed.startsWith('note1')) {
    const decoded = nip19.decode(trimmed);
    if (decoded.type === 'note') {
      return { id: decoded.data.toLowerCase(), relays: [], author: '' };
    }
  } else if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return { id: trimmed.toLowerCase(), relays: [], author: '' };
  }
  return { id: '', relays: [], author: '' };
}

function extractNip65RelayUrls(ev: any): string[] {
  if (!ev || !Array.isArray(ev.tags)) return [];
  const urls: string[] = [];
  for (const tag of ev.tags) {
    if (!Array.isArray(tag) || tag[0] !== 'r' || typeof tag[1] !== 'string') continue;
    const marker = typeof tag[2] === 'string' ? tag[2].trim().toLowerCase() : '';
    if (marker === 'read') continue;
    const normalized = normalizeRelayUrl(tag[1]);
    if (normalized && !urls.includes(normalized)) {
      urls.push(normalized);
      if (urls.length >= MAX_NIP65_RELAYS) break;
    }
  }
  return urls;
}

function fetchNip65Relays(
  authorPubkey: string,
  seedRelays: string[],
  isCancelled: () => boolean
): Promise<string[]> {
  const normalizedAuthor = (authorPubkey || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalizedAuthor) || isCancelled()) {
    return Promise.resolve([]);
  }

  const relaysToQuery = Array.from(
    new Set(
      seedRelays
        .map(normalizeRelayUrl)
        .filter((u): u is string => Boolean(u))
    )
  );
  if (relaysToQuery.length === 0) {
    return Promise.resolve([]);
  }

  return new Promise<string[]>((resolve) => {
    let settled = false;
    let remaining = relaysToQuery.length;
    let newestEvent: any = null;
    const sockets: WebSocket[] = [];

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const ws of sockets) {
        try {
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close();
          }
        } catch {
          // Safe close
        }
      }
      resolve(newestEvent ? extractNip65RelayUrls(newestEvent) : []);
    };

    const onRelayDone = () => {
      remaining -= 1;
      if (remaining <= 0 || isCancelled()) {
        finish();
      }
    };

    const timer = setTimeout(finish, NIP65_FETCH_TIMEOUT_MS);
    const subId = `nip65_${Math.random().toString(36).substring(2, 10)}`;

    for (const url of relaysToQuery) {
      if (isCancelled()) {
        finish();
        return;
      }
      try {
        const ws = new WebSocket(url);
        sockets.push(ws);
        let relayFinished = false;
        const doneOnce = () => {
          if (relayFinished) return;
          relayFinished = true;
          onRelayDone();
        };

        ws.onopen = () => {
          if (settled || isCancelled()) {
            doneOnce();
            return;
          }
          try {
            ws.send(JSON.stringify(["REQ", subId, { kinds: [10002], authors: [normalizedAuthor], limit: 1 }]));
          } catch {
            doneOnce();
          }
        };

        ws.onmessage = (event) => {
          if (settled || isCancelled()) return;
          try {
            const msg = JSON.parse(event.data);
            if (!Array.isArray(msg)) return;
            if (msg[0] === 'EVENT' && msg[1] === subId && msg[2]) {
              const ev = msg[2];
              if (
                ev.kind === 10002 &&
                typeof ev.created_at === 'number' &&
                (!newestEvent || ev.created_at > newestEvent.created_at)
              ) {
                newestEvent = ev;
              }
            } else if (msg[0] === 'EOSE' && msg[1] === subId) {
              doneOnce();
            }
          } catch {
            // Ignore malformed relay frame
          }
        };

        ws.onerror = () => doneOnce();
        ws.onclose = () => doneOnce();
      } catch {
        onRelayDone();
      }
    }
  });
}

function parseNonNegativeInt(raw: string, fallback: number): number {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  const parsed = parseInt(trimmed, 10);
  if (isNaN(parsed) || parsed < 0) return fallback;
  return parsed;
}

function parseDecimalWithMixedSeparators(raw: string): number | null {
  const cleaned = raw.trim().replace(/\s+/g, '');
  if (!cleaned) return null;

  const hasComma = cleaned.includes(',');
  const hasDot = cleaned.includes('.');

  let normalized = cleaned;
  if (hasComma && hasDot) {
    const lastComma = cleaned.lastIndexOf(',');
    const lastDot = cleaned.lastIndexOf('.');
    if (lastComma > lastDot) {
      // European format: 1.650.000,50 -> 1650000.50
      normalized = cleaned.replace(/\./g, '').replace(',', '.');
    } else {
      // US format: 1,650,000.50 -> 1650000.50
      normalized = cleaned.replace(/,/g, '');
    }
  } else if (hasComma) {
    const parts = cleaned.split(',');
    if (parts.length === 2 && parts[1].length > 0 && parts[1].length <= 2 && parts[0].length <= 3) {
      // Decimal shorthand like 1,65m or 2,5k
      normalized = `${parts[0]}.${parts[1]}`;
    } else if (/^\d{1,3}(?:,\d{3})+$/.test(cleaned)) {
      normalized = cleaned.replace(/,/g, '');
    } else {
      normalized = cleaned.replace(',', '.');
    }
  } else if (hasDot) {
    if (/^\d{1,3}(?:\.\d{3})+$/.test(cleaned)) {
      // Period-grouped thousands like 1.650.000
      normalized = cleaned.replace(/\./g, '');
    }
  }

  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseBidTokenToSats(rawNum: string, unit: string): number | null {
  if (!rawNum || rawNum.startsWith('+')) return null;

  if (unit === 'btc') {
    const btc = parseDecimalWithMixedSeparators(rawNum);
    if (btc === null || !(btc > 0 && btc < 21000000)) return null;
    return Math.round(btc * 100000000);
  }

  if (unit === 'sats' || unit === 'sat' || unit === 'satoshi' || unit === 'satoshis') {
    const sats = parseDecimalWithMixedSeparators(rawNum);
    if (sats === null || sats <= 0 || !Number.isInteger(sats)) return null;
    return sats;
  }

  if (unit === 'k' || unit === 'm') {
    const mult = unit === 'm' ? 1000000 : 1000;
    const num = parseDecimalWithMixedSeparators(rawNum);
    if (num === null || !(num > 0)) return null;
    return Math.round(num * mult);
  }

  // Unitless number: support comma/period grouped integers and fractional BTC (< 1)
  const trimmed = rawNum.trim();
  if (/^\d{1,3}(?:,\d{3})+$/.test(trimmed)) {
    return parseInt(trimmed.replace(/,/g, ''), 10);
  }
  if (/^\d{1,3}(?:\.\d{3})+$/.test(trimmed)) {
    return parseInt(trimmed.replace(/\./g, ''), 10);
  }
  if (!trimmed.includes(',') && !trimmed.includes('.')) {
    const val = parseInt(trimmed, 10);
    return Number.isNaN(val) || val < 0 ? null : val;
  }

  const dec = parseDecimalWithMixedSeparators(trimmed);
  if (dec !== null && dec > 0 && dec < 1) {
    return Math.round(dec * 100000000);
  }
  return null;
}

function compareBidsByAmount(a: Bid, b: Bid): number {
  if (b.amountSats !== a.amountSats) return b.amountSats - a.amountSats;
  return a.id.localeCompare(b.id);
}

function normalizePubkey(pubkey: string): string {
  return (pubkey || '').trim().toLowerCase();
}

function resolveTopBids(
  candidates: Bid[],
  startingBidSats: number,
  maxCreatedAt?: number | null
): { winner: Bid | null; tiedWinners: Bid[]; topAmountSats: number | null } {
  const qualifying = candidates.filter(b => {
    if (b.amountSats < startingBidSats) return false;
    if (typeof maxCreatedAt === 'number' && b.createdAt > maxCreatedAt) return false;
    return true;
  });

  if (qualifying.length === 0) {
    return { winner: null, tiedWinners: [], topAmountSats: null };
  }

  const maxAmount = Math.max(...qualifying.map(b => b.amountSats));
  const atMax = qualifying.filter(b => b.amountSats === maxAmount);

  // Deduplicate by normalized pubkey so repeat posts of the same top amount by one npub do not self-tie
  const bestByPubkey = new Map<string, Bid>();
  for (const bid of atMax) {
    const key = normalizePubkey(bid.pubkey) || bid.id;
    const existing = bestByPubkey.get(key);
    if (
      !existing ||
      bid.createdAt < existing.createdAt ||
      (bid.createdAt === existing.createdAt && bid.id.localeCompare(existing.id) < 0)
    ) {
      bestByPubkey.set(key, bid);
    }
  }

  const distinctTopBidders = Array.from(bestByPubkey.values()).sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
    return a.id.localeCompare(b.id);
  });

  if (distinctTopBidders.length > 1) {
    return { winner: null, tiedWinners: distinctTopBidders, topAmountSats: maxAmount };
  }

  return { winner: distinctTopBidders[0], tiedWinners: [], topAmountSats: maxAmount };
}

const NON_BID_CONTEXT_WORDS = new Set([
  'block', 'blocks', 'height', 'hash', 'id', 'ids',
  'note', 'notes', 'event', 'events', 'nevent', 'note1', 'npub', 'npub1', 'naddr', 'nprofile',
  'tx', 'txid', 'year', 'yr', 'epoch', 'version', 'ver', 'port', 'channel'
]);

const UNIT_WORDS = new Set(['btc', 'sats', 'sat', 'satoshis', 'satoshi', 'k', 'm']);

function isNonBidContext(text: string, matchStart: number, matchEnd: number, rawToken: string): boolean {
  if (rawToken.startsWith('+') || rawToken.includes(' ') || rawToken.includes('_') || rawToken.includes("'")) {
    return true;
  }

  const before = text.slice(0, matchStart);
  const after = text.slice(matchEnd);

  if (before.endsWith('#') || /[a-z0-9]$/.test(before)) {
    return true;
  }

  const gluedAfterMatch = after.match(/^([a-z]+)/);
  if (gluedAfterMatch && !UNIT_WORDS.has(gluedAfterMatch[1])) {
    return true;
  }

  const prevWordMatch = before.match(/([a-z0-9]+)\s*[:=#-]?\s*$/);
  if (prevWordMatch && NON_BID_CONTEXT_WORDS.has(prevWordMatch[1])) {
    return true;
  }

  const nextWordMatch = after.match(/^\s*[:=#-]?\s*([a-z0-9]+)/);
  if (nextWordMatch && NON_BID_CONTEXT_WORDS.has(nextWordMatch[1]) && !UNIT_WORDS.has(nextWordMatch[1])) {
    return true;
  }

  return false;
}

export function extractSatsFromText(text: string, startingBidSats: number = 0): number | null {
  if (!text) return null;

  const sanitized = text
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\b(?:nevent1|note1|npub1|nprofile1|naddr1)[023456789acdefghjklmnpqrstuvwxyz]+\b/g, ' ')
    .replace(/\b[0-9a-f]{16,}\b/g, ' ');

  const candidates: number[] = [];
  const tokenRegex = /([+]?\d+(?:[.,]\d+)*)\s*(btc|satoshis?|sats?|k|m)?(?![a-z0-9_])/g;

  let match: RegExpExecArray | null;
  while ((match = tokenRegex.exec(sanitized)) !== null) {
    const rawNum = match[1];
    const unit = match[2] || '';
    const startIdx = match.index;
    const endIdx = startIdx + match[0].length;

    if (isNonBidContext(sanitized, startIdx, endIdx, rawNum)) {
      continue;
    }

    const amount = parseBidTokenToSats(rawNum, unit);
    if (amount !== null) {
      candidates.push(amount);
    }
  }

  const qualifying = candidates.filter(amount => amount >= startingBidSats);
  if (qualifying.length === 0) {
    return null;
  }

  return Math.max(...qualifying);
}

export default function App() {
  // Parse URL parameters or defaults
  const [neventInput, setNeventInput] = useState<string>(() => {
    const params = new URLSearchParams(window.location.search);
    return params.get('nevent') || params.get('e') || DEFAULT_TEST_NEVENT;
  });

  const [anchorInput, setAnchorInput] = useState<string>(() => {
    const params = new URLSearchParams(window.location.search);
    return params.get('anchor') || '';
  });

  const [showAnchorField, setShowAnchorField] = useState<boolean>(() => Boolean(anchorInput.trim()));

  const [startingBidInput, setStartingBidInput] = useState<string>(() => {
    const params = new URLSearchParams(window.location.search);
    const start = params.get('start') || params.get('starting_bid') || params.get('bid');
    return start !== null ? start : String(DEFAULT_STARTING_BID);
  });

  const [targetBlockInput, setTargetBlockInput] = useState<string>(() => {
    const params = new URLSearchParams(window.location.search);
    const block = params.get('block') || params.get('height') || params.get('closing_block');
    return block !== null ? block : String(DEFAULT_TARGET_BLOCK);
  });

  // Decoded event details
  const [decodedEventId, setDecodedEventId] = useState<string>('');
  const [anchorEventId, setAnchorEventId] = useState<string>('');
  const [decodedRelays, setDecodedRelays] = useState<string[]>(DEFAULT_RELAYS);
  const [authorPubkey, setAuthorPubkey] = useState<string>('');

  // Live Bitcoin Block Height & Closing Block Timestamp
  const [currentBlockHeight, setCurrentBlockHeight] = useState<number | null>(null);
  const [closingBlockTimestamp, setClosingBlockTimestamp] = useState<number | null>(null);
  const [liveWitnessedAt, setLiveWitnessedAt] = useState<string | null>(null);
  const [wasLiveBeforeClose, setWasLiveBeforeClose] = useState<boolean>(true);
  const [wsBlockConnected, setWsBlockConnected] = useState<boolean>(false);
  const [isLiveBlockFetching, setIsLiveBlockFetching] = useState<boolean>(true);
  const [blockFetchError, setBlockFetchError] = useState<string | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null);

  // Bids state
  const [bids, setBids] = useState<Bid[]>([]);
  const [relaysStatus, setRelaysStatus] = useState<RelayStatus[]>([]);
  const [isListening, setIsListening] = useState<boolean>(false);
  const [copiedLink, setCopiedLink] = useState<boolean>(false);
  const [copiedAnnouncement, setCopiedAnnouncement] = useState<boolean>(false);
  const [showTesterModal, setShowTesterModal] = useState<boolean>(() => {
    const params = new URLSearchParams(window.location.search);
    return params.get('configure') === '1';
  });
  const [modalTab, setModalTab] = useState<'config' | 'witness'>(() => {
    const params = new URLSearchParams(window.location.search);
    return params.get('configure') === '1' ? 'config' : 'config';
  });
  const [witnessPollSeconds, setWitnessPollSeconds] = useState<string>('120');
  const [witnessLogPath, setWitnessLogPath] = useState<string>('nostrauction_bids.jsonl');
  const [witnessNoBell, setWitnessNoBell] = useState<boolean>(false);
  const [witnessNoNip65, setWitnessNoNip65] = useState<boolean>(false);
  const [witnessMaxHops, setWitnessMaxHops] = useState<string>('0');
  const [witnessSweepBudget, setWitnessSweepBudget] = useState<string>('45');
  const [finalizedWinner, setFinalizedWinner] = useState<Bid | null>(null);
  const [finalizedTiedWinners, setFinalizedTiedWinners] = useState<Bid[]>([]);
  const [winnerDisplayedAt, setWinnerDisplayedAt] = useState<string | null>(null);
  const [auctionFinalized, setAuctionFinalized] = useState<boolean>(false);
  const [soundEnabled, setSoundEnabled] = useState<boolean>(false);

  const soundAudioRef = useRef<HTMLAudioElement | null>(null);
  const lastFinalizedSoundRef = useRef<boolean>(false);

  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.get('configure') === '1') {
      setModalTab('config');
      setShowTesterModal(true);
      url.searchParams.delete('configure');
      window.history.replaceState({}, '', url.toString());
    }
  }, []);

  const getSoundAudio = useCallback(() => {
    if (typeof window === 'undefined') return null;
    if (!soundAudioRef.current) {
      const audio = new Audio(bitcoinSoundUrl);
      audio.preload = 'auto';
      audio.volume = 1.0;
      audio.addEventListener('error', () => {
        console.warn("Audio failed to load or decode:", audio.error);
      });
      soundAudioRef.current = audio;
    }
    return soundAudioRef.current;
  }, []);

  const triggerSoundPlayback = useCallback((showAutoplayAlert: boolean) => {
    const audio = getSoundAudio();
    if (!audio) return;
    try {
      audio.currentTime = 0;
      const playPromise = audio.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch((err: any) => {
          if (err?.name === 'NotAllowedError') {
            console.warn("Autoplay blocked:", err);
            if (showAutoplayAlert) {
              window.alert("Browser autoplay policy blocked audio. Please click the sound toggle again or check site audio settings.");
            }
          } else {
            console.warn("Audio playback error:", err);
          }
        });
      }
    } catch (e) {
      console.warn("Audio error:", e);
    }
  }, [getSoundAudio]);

  const handleToggleSound = () => {
    const next = !soundEnabled;
    setSoundEnabled(next);
    if (next) {
      triggerSoundPlayback(true);
    } else if (soundAudioRef.current) {
      soundAudioRef.current.pause();
      soundAudioRef.current.currentTime = 0;
    }
  };

  useEffect(() => {
    if (!auctionFinalized || !wasLiveBeforeClose) {
      lastFinalizedSoundRef.current = false;
      return;
    }
    if (soundEnabled && !lastFinalizedSoundRef.current) {
      lastFinalizedSoundRef.current = true;
      triggerSoundPlayback(false);
    }
  }, [auctionFinalized, wasLiveBeforeClose, soundEnabled, triggerSoundPlayback]);

  // WebSocket & block-state refs
  const stopRelayConnectionsRef = useRef<(() => void) | null>(null);
  const addRelayToPoolRef = useRef<((relayUrl: string) => void) | null>(null);
  const bidsRef = useRef<Bid[]>([]);
  const rawThreadEventsRef = useRef(new Map());
  const simulatedBidsRef = useRef<Bid[]>([]);
  const rootIdsRef = useRef<Set<string>>(new Set());
  const wasLiveBeforeCloseRef = useRef<boolean>(true);
  const currentBlockHeightRef = useRef<number | null>(null);
  const liveCloseLockedRef = useRef<boolean>(false);
  const auctionFinalizedRef = useRef<boolean>(false);
  const liveWitnessedAtRef = useRef<string | null>(null);
  const finalizationSnapshotRef = useRef<Bid[] | null>(null);
  const finalizationStartedRef = useRef<boolean>(false);
  const timestampFetchInFlightRef = useRef<boolean>(false);
  const targetBlockNumRef = useRef<number>(DEFAULT_TARGET_BLOCK);
  const startingBidNumRef = useRef<number>(DEFAULT_STARTING_BID);
  const initialBlockLoadedRef = useRef<boolean>(false);
  const wsConnectedRef = useRef<boolean>(false);
  const oneBlockAlertPlayedRef = useRef<boolean>(false);
  const decodedRelaysRef = useRef<string[]>(DEFAULT_RELAYS);

  const targetBlockNum = parseNonNegativeInt(targetBlockInput, DEFAULT_TARGET_BLOCK);
  const startingBidNum = parseNonNegativeInt(startingBidInput, DEFAULT_STARTING_BID);

  useEffect(() => {
    decodedRelaysRef.current = decodedRelays;
  }, [decodedRelays]);

  useEffect(() => {
    auctionFinalizedRef.current = auctionFinalized;
  }, [auctionFinalized]);

  const rebuildBidsFromCache = useCallback((minBidSats: number) => {
    const cache = ensureMapRef<string, RawThreadEvent>(rawThreadEventsRef);
    const roots = ensureSetRef<string>(rootIdsRef);
    const simBids = ensureArrayRef<Bid>(simulatedBidsRef);
    const parsedFromThread: Bid[] = [];

    cache.forEach(({ ev, relayUrl }, evId) => {
      if (roots.has(evId)) return;
      if (!ev || typeof ev.content !== 'string' || !ev.pubkey) return;
      const amount = extractSatsFromText(ev.content, minBidSats);
      if (amount && amount > 0) {
        parsedFromThread.push({
          id: evId,
          pubkey: String(ev.pubkey).toLowerCase(),
          content: ev.content,
          amountSats: amount,
          createdAt: typeof ev.created_at === 'number' ? ev.created_at : Math.floor(Date.now() / 1000),
          relayUrl,
        });
      }
    });

    const combined = [...parsedFromThread, ...simBids].sort(compareBidsByAmount);
    bidsRef.current = combined;
    setBids(combined);
  }, []);

  useEffect(() => {
    targetBlockNumRef.current = targetBlockNum;
  }, [targetBlockNum]);

  useEffect(() => {
    startingBidNumRef.current = startingBidNum;
    if (!liveCloseLockedRef.current && !auctionFinalizedRef.current) {
      rebuildBidsFromCache(startingBidNum);
    }
  }, [startingBidNum, rebuildBidsFromCache]);

  // Parse primary + optional secondary anchor relay hints using nostr-tools
  useEffect(() => {
    try {
      const primary = decodeNeventDetails(neventInput);
      const secondary = anchorInput.trim() ? decodeNeventDetails(anchorInput) : { id: '', relays: [], author: '' };

      const eventId = primary.id || "7f70b7952e379bc5943b7e7a7a58a74b1e4c32b535d4f3b7d8b53d4f3b7d8b53";
      const normalizedRelays = Array.from(
        new Set(
          [...primary.relays, ...secondary.relays, ...DEFAULT_RELAYS]
            .map(normalizeRelayUrl)
            .filter((u): u is string => Boolean(u))
        )
      );

      setDecodedEventId(eventId);
      setAnchorEventId(secondary.id);
      setDecodedRelays(normalizedRelays);
      setAuthorPubkey(primary.author || secondary.author || '');

      setRelaysStatus(normalizedRelays.map(url => ({
        url,
        connected: false,
        eoseReceived: false
      })));
    } catch (err) {
      console.error("Failed to decode nevent:", err);
      setDecodedEventId(neventInput);
      setAnchorEventId('');
      setDecodedRelays(DEFAULT_RELAYS);
      setRelaysStatus(DEFAULT_RELAYS.map(url => ({ url, connected: false, eoseReceived: false })));
    }
  }, [neventInput, anchorInput]);

  // Reset auction-finalization state when the auction parameters change.
  useEffect(() => {
    setFinalizedWinner(null);
    setFinalizedTiedWinners([]);
    setWinnerDisplayedAt(null);
    setLiveWitnessedAt(null);
    liveWitnessedAtRef.current = null;
    setAuctionFinalized(false);
    auctionFinalizedRef.current = false;
    setClosingBlockTimestamp(null);
    lastFinalizedSoundRef.current = false;
    oneBlockAlertPlayedRef.current = false;
    const knownHeight = currentBlockHeightRef.current;
    const alreadyPastClosingBlock = knownHeight !== null && knownHeight >= targetBlockNum;
    setWasLiveBeforeClose(!alreadyPastClosingBlock);
    wasLiveBeforeCloseRef.current = !alreadyPastClosingBlock;
    liveCloseLockedRef.current = false;
    finalizationSnapshotRef.current = null;
    finalizationStartedRef.current = false;
    timestampFetchInFlightRef.current = false;
    initialBlockLoadedRef.current = knownHeight !== null;
  }, [decodedEventId, anchorEventId, startingBidNum, targetBlockNum]);

  // Play alert sound when exactly 1 block remains before target closing block
  useEffect(() => {
    if (currentBlockHeight !== null && currentBlockHeight === targetBlockNum - 1) {
      if (!oneBlockAlertPlayedRef.current) {
        oneBlockAlertPlayedRef.current = true;
        if (soundEnabled) {
          triggerSoundPlayback(false);
        }
      }
    }
  }, [currentBlockHeight, targetBlockNum, soundEnabled, triggerSoundPlayback]);

  // Resolves block hash -> block object -> exact Unix timestamp (seconds) from mempool.space.
  const fetchClosingBlockTimestamp = useCallback(async (blockHeight: number): Promise<number | null> => {
    try {
      const hashRes = await fetch(`https://mempool.space/api/block-height/${blockHeight}`, { cache: 'no-store' });
      if (!hashRes.ok) return null;
      const blockHash = (await hashRes.text()).trim();
      if (!blockHash) return null;
      const blockRes = await fetch(`https://mempool.space/api/block/${encodeURIComponent(blockHash)}`, { cache: 'no-store' });
      if (!blockRes.ok) return null;
      const blockData = await blockRes.json();
      if (typeof blockData.timestamp === 'number') return blockData.timestamp;
      return null;
    } catch (tsErr) {
      console.warn("Failed to fetch closing block timestamp:", tsErr);
      return null;
    }
  }, []);

  // Generates and displays the winner/tie banner ONLY after the exact block Unix timestamp is obtained.
  const finalizeLiveAuction = useCallback((blockTimestamp: number, witnessIso: string) => {
    if (finalizationStartedRef.current || !wasLiveBeforeCloseRef.current) return;
    finalizationStartedRef.current = true;
    setClosingBlockTimestamp(blockTimestamp);
    setLiveWitnessedAt(witnessIso);

    const snapshot = finalizationSnapshotRef.current || ensureArrayRef<Bid>(bidsRef);
    const { winner, tiedWinners } = resolveTopBids(snapshot, startingBidNum, blockTimestamp);

    setFinalizedWinner(winner);
    setFinalizedTiedWinners(tiedWinners);
    if (winner || tiedWinners.length > 0) {
      setWinnerDisplayedAt(new Date().toISOString());
    }
    setAuctionFinalized(true);
    auctionFinalizedRef.current = true;
    setShowTesterModal(false);
  }, [startingBidNum]);

  const applyObservedBlockHeight = useCallback(
    (
      height: number,
      fromInitialLoad: boolean,
      observedBlockTimestamp?: number,
      fromMempoolWs: boolean = false
    ) => {
      if (isNaN(height) || height <= 0) return;
      const nowSec = Math.floor(Date.now() / 1000);
      const arrivalIso = new Date().toISOString();
      const foregroundFocused = isTabForegroundFocused();

      // REST tracker updates height/sync state only; live-witness lockdown is strictly WS-driven.
      if (!fromMempoolWs) {
        currentBlockHeightRef.current =
          currentBlockHeightRef.current === null ? height : Math.max(currentBlockHeightRef.current, height);
        setCurrentBlockHeight(prev => (prev === null || height > prev ? height : prev));
        setLastSyncedAt(nowSec);
        setBlockFetchError(null);
        if (fromInitialLoad) {
          initialBlockLoadedRef.current = true;
          if (height >= targetBlockNumRef.current) {
            setWasLiveBeforeClose(false);
            wasLiveBeforeCloseRef.current = false;
            fetchClosingBlockTimestamp(targetBlockNumRef.current).then(timestamp => {
              if (timestamp !== null) setClosingBlockTimestamp(timestamp);
            });
          }
        }
        return;
      }

      currentBlockHeightRef.current =
        currentBlockHeightRef.current === null ? height : Math.max(currentBlockHeightRef.current, height);
      setCurrentBlockHeight(prev => (prev === null || height > prev ? height : prev));
      setLastSyncedAt(nowSec);
      setBlockFetchError(null);

      if (!fromInitialLoad && !initialBlockLoadedRef.current) return;

      const target = targetBlockNumRef.current;
      if (height >= target) {
        if (!foregroundFocused) {
          setWasLiveBeforeClose(false);
          wasLiveBeforeCloseRef.current = false;
          fetchClosingBlockTimestamp(target).then(timestamp => {
            if (timestamp !== null) setClosingBlockTimestamp(timestamp);
          });
        } else {
          // Foreground tab received the target block over Mempool WS: lock immediately.
          if (wasLiveBeforeCloseRef.current && !liveCloseLockedRef.current) {
            liveCloseLockedRef.current = true;
            finalizationSnapshotRef.current = [...ensureArrayRef<Bid>(bidsRef)];
            liveWitnessedAtRef.current = arrivalIso;
            setLiveWitnessedAt(arrivalIso);
            stopRelayConnectionsRef.current?.();
          }

          if (wasLiveBeforeCloseRef.current && liveCloseLockedRef.current && !finalizationStartedRef.current) {
            const witnessStamp = liveWitnessedAtRef.current || arrivalIso;
            if (typeof observedBlockTimestamp === 'number') {
              finalizeLiveAuction(observedBlockTimestamp, witnessStamp);
            } else if (!timestampFetchInFlightRef.current) {
              timestampFetchInFlightRef.current = true;
              fetchClosingBlockTimestamp(target).then(timestamp => {
                timestampFetchInFlightRef.current = false;
                if (timestamp !== null) {
                  finalizeLiveAuction(timestamp, witnessStamp);
                }
              });
            }
          }
        }
      } else {
        setClosingBlockTimestamp(null);
      }

      initialBlockLoadedRef.current = true;
    },
    [fetchClosingBlockTimestamp, finalizeLiveAuction]
  );

  const fetchBlockHeight = useCallback(async () => {
    setIsLiveBlockFetching(true);
    const isFirstLoad = !initialBlockLoadedRef.current;
    try {
      const res = await fetch('https://mempool.space/api/blocks/tip/height', { cache: 'no-store' });
      if (!res.ok) throw new Error("Failed to fetch block height");
      const heightText = await res.text();
      const height = parseInt(heightText.trim(), 10);
      if (!isNaN(height) && height > 0) {
        applyObservedBlockHeight(height, isFirstLoad, undefined, false);
      }
    } catch (err) {
      console.warn("Mempool API fetch error:", err);
      setBlockFetchError("Mempool API unreachable");
    } finally {
      setIsLiveBlockFetching(false);
    }
  }, [applyObservedBlockHeight]);

  useEffect(() => {
    fetchBlockHeight();
  }, [fetchBlockHeight]);

  // Instant block updates via mempool.space WebSocket with reconnect backoff & tab wake-up recovery
  useEffect(() => {
    let closedByCleanup = false;
    let reconnectAttempt = 0;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let fallbackPollTimer: ReturnType<typeof setInterval> | null = null;
    let activeWs: WebSocket | null = null;

    const setConnectedState = (connected: boolean) => {
      wsConnectedRef.current = connected;
      setWsBlockConnected(connected);
    };

    const clearReconnectTimer = () => {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };

    const connectBlockWs = () => {
      if (closedByCleanup) return;
      clearReconnectTimer();

      if (activeWs) {
        if (activeWs.readyState === WebSocket.OPEN) {
          try {
            activeWs.send(JSON.stringify({ action: "want", data: ["blocks"] }));
          } catch {
            // Safe send
          }
          return;
        }
        if (activeWs.readyState === WebSocket.CONNECTING) {
          return;
        }
        try {
          activeWs.close();
        } catch {
          // Safe close
        }
      }

      try {
        const ws = new WebSocket('wss://mempool.space/api/v1/ws');
        activeWs = ws;

        ws.onopen = () => {
          if (closedByCleanup || activeWs !== ws) {
            ws.close();
            return;
          }
          reconnectAttempt = 0;
          setConnectedState(true);
          setBlockFetchError(null);
          setIsLiveBlockFetching(false);
          ws.send(JSON.stringify({ action: "want", data: ["blocks"] }));
        };

        ws.onmessage = (event) => {
          if (closedByCleanup || activeWs !== ws) return;
          try {
            const msg = JSON.parse(event.data);
            if (typeof msg?.block?.height === 'number') {
              applyObservedBlockHeight(msg.block.height, false, msg.block.timestamp, true);
            } else if (typeof msg?.blocks?.height === 'number') {
              applyObservedBlockHeight(msg.blocks.height, false, msg.blocks.timestamp, true);
            } else if (Array.isArray(msg?.blocks) && msg.blocks.length > 0 && typeof msg.blocks[0]?.height === 'number') {
              applyObservedBlockHeight(msg.blocks[0].height, false, msg.blocks[0].timestamp, true);
            } else if (typeof msg?.['mempool-blocks'] !== 'undefined') {
              setLastSyncedAt(Math.floor(Date.now() / 1000));
            }
          } catch (e) {
            console.warn("Failed to parse mempool WS frame:", e);
          }
        };

        ws.onerror = () => {
          if (activeWs === ws) {
            setConnectedState(false);
          }
        };

        ws.onclose = () => {
          if (activeWs === ws) {
            activeWs = null;
            setConnectedState(false);
          }
          if (closedByCleanup) return;
          const delayMs = Math.min(1000 * Math.pow(2, reconnectAttempt), 30000);
          reconnectAttempt += 1;
          reconnectTimer = setTimeout(connectBlockWs, delayMs);
        };
      } catch (e) {
        setConnectedState(false);
        if (!closedByCleanup) {
          const delayMs = Math.min(1000 * Math.pow(2, reconnectAttempt), 30000);
          reconnectAttempt += 1;
          reconnectTimer = setTimeout(connectBlockWs, delayMs);
        }
      }
    };

    const wakeUpBlockStream = () => {
      if (closedByCleanup) return;
      fetchBlockHeight();
      if (!activeWs || (activeWs.readyState !== WebSocket.OPEN && activeWs.readyState !== WebSocket.CONNECTING)) {
        reconnectAttempt = 0;
        connectBlockWs();
      } else if (activeWs.readyState === WebSocket.OPEN) {
        try {
          activeWs.send(JSON.stringify({ action: "want", data: ["blocks"] }));
        } catch {
          // Safe send
        }
      }
    };

    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        wakeUpBlockStream();
      }
    };

    const onFocus = () => {
      wakeUpBlockStream();
    };

    const onOnline = () => {
      wakeUpBlockStream();
    };

    if (typeof window !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
      window.addEventListener('focus', onFocus);
      window.addEventListener('online', onOnline);
    }

    connectBlockWs();

    fallbackPollTimer = setInterval(() => {
      if (!closedByCleanup && !wsConnectedRef.current) {
        fetchBlockHeight();
      }
    }, BLOCK_POLL_INTERVAL_MS);

    return () => {
      closedByCleanup = true;
      setConnectedState(false);
      if (typeof window !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
        window.removeEventListener('focus', onFocus);
        window.removeEventListener('online', onOnline);
      }
      clearReconnectTimer();
      if (fallbackPollTimer) clearInterval(fallbackPollTimer);
      if (activeWs && (activeWs.readyState === WebSocket.OPEN || activeWs.readyState === WebSocket.CONNECTING)) {
        activeWs.close();
      }
    };
  }, [applyObservedBlockHeight, fetchBlockHeight]);

  const auctionClosed = currentBlockHeight !== null && currentBlockHeight >= targetBlockNum;
  const effectiveCutoffTimestamp = auctionClosed ? closingBlockTimestamp : null;

  const sortedBids = [...bids].sort(compareBidsByAmount);

  const validBids = sortedBids.filter(b => {
    if (b.amountSats < startingBidNum) return false;
    if (effectiveCutoffTimestamp !== null && b.createdAt > effectiveCutoffTimestamp) return false;
    return true;
  });

  const liveResolution = resolveTopBids(bids, startingBidNum, effectiveCutoffTimestamp);
  const displayedWinner = auctionClosed && wasLiveBeforeClose ? finalizedWinner : liveResolution.winner;
  const displayedTiedWinners = auctionClosed && wasLiveBeforeClose ? finalizedTiedWinners : liveResolution.tiedWinners;
  const isTiedAtClose = auctionClosed && displayedTiedWinners.length > 1;
  const isTiedLive = !auctionClosed && liveResolution.tiedWinners.length > 1;
  const activeTiedBids = isTiedAtClose ? displayedTiedWinners : isTiedLive ? liveResolution.tiedWinners : [];
  const tiedAmountSats = activeTiedBids.length > 1 ? activeTiedBids[0].amountSats : null;

  const showcaseBid = auctionClosed && wasLiveBeforeClose
    ? (finalizedWinner || (!auctionFinalized ? liveResolution.winner : null))
    : liveResolution.winner;
  const connectedRelays = relaysStatus.filter(r => r.connected);

  const relaySessionKey = `${decodedEventId}|${anchorEventId}|${authorPubkey}`;

  // Connect to Relays WebSocket with jittered backoff, watchdog, tab wake-up, and batched ID walking
  useEffect(() => {
    if (!decodedEventId || decodedRelays.length === 0) return;
    if (liveCloseLockedRef.current || auctionFinalizedRef.current) return;

    setIsListening(true);
    ensureMapRef<string, RawThreadEvent>(rawThreadEventsRef).clear();
    simulatedBidsRef.current = [];
    setBids([]);
    bidsRef.current = [];

    const sockets = new Map<string, WebSocket>();
    const activeRelayUrls = new Set<string>();
    const reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
    const reconnectAttempts = new Map<string, number>();
    let stopped = false;

    const rootEventIds = Array.from(
      new Set([decodedEventId, anchorEventId].map(id => id.toLowerCase()).filter(Boolean))
    );
    const roots = ensureSetRef<string>(rootIdsRef);
    roots.clear();
    for (const rId of rootEventIds) roots.add(rId);

    const discoveredEventIds = new Set<string>(rootEventIds);
    const queuedWalkIds = new Set<string>(rootEventIds);
    const pendingBatchIds = new Set<string>();
    const seenEventIds = new Set<string>();
    const pendingByParentId = new Map<string, Array<{ ev: any; relayUrl: string }>>();
    const activeSubRelayMap = new Map<string, string>();
    const relayPendingSubs = new Map<string, Set<string>>();

    let batchTimer: ReturnType<typeof setTimeout> | null = null;
    let watchdogTimer: ReturnType<typeof setInterval> | null = null;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

    const canKeepReconnecting = () => !stopped && !liveCloseLockedRef.current && !auctionFinalizedRef.current;

    const clearReconnectTimer = (url: string) => {
      const timer = reconnectTimers.get(url);
      if (timer) {
        clearTimeout(timer);
        reconnectTimers.delete(url);
      }
    };

    const cleanupLifecycleListeners = () => {
      if (typeof window !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
        window.removeEventListener('focus', onFocus);
        window.removeEventListener('online', onOnline);
      }
    };

    const stopConnections = () => {
      if (stopped) return;
      stopped = true;
      cleanupLifecycleListeners();
      if (batchTimer !== null) {
        clearTimeout(batchTimer);
        batchTimer = null;
      }
      if (watchdogTimer !== null) {
        clearInterval(watchdogTimer);
        watchdogTimer = null;
      }
      if (heartbeatTimer !== null) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      reconnectTimers.forEach(timer => clearTimeout(timer));
      reconnectTimers.clear();
      pendingBatchIds.clear();
      sockets.forEach(sock => {
        if (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING) {
          try { sock.close(); } catch (e) { console.warn("Failed to close relay socket:", e); }
        }
      });
      sockets.clear();
      activeRelayUrls.clear();
      setIsListening(false);
      setRelaysStatus(prev => prev.map(r => ({ ...r, connected: false })));
    };
    stopRelayConnectionsRef.current = stopConnections;

    const markRelayEoseIfReady = (relayUrl: string) => {
      if (!canKeepReconnecting()) return;
      const pending = relayPendingSubs.get(relayUrl);
      if (!pending || pending.size === 0) {
        setRelaysStatus(prev => prev.map(r => r.url === relayUrl ? { ...r, eoseReceived: true } : r));
      }
    };

    const registerSubscription = (ws: WebSocket, relayUrl: string, subId: string, filter: Record<string, any>) => {
      if (!canKeepReconnecting()) return;
      activeSubRelayMap.set(subId, relayUrl);
      let setForRelay = relayPendingSubs.get(relayUrl);
      if (!setForRelay) {
        setForRelay = new Set<string>();
        relayPendingSubs.set(relayUrl, setForRelay);
      }
      setForRelay.add(subId);
      setRelaysStatus(prev => prev.map(r => r.url === relayUrl ? { ...r, eoseReceived: false } : r));

      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(["REQ", subId, filter]));
      }
    };

    const sendRootSubscriptions = (sock: WebSocket, relayUrl: string) => {
      if (!canKeepReconnecting() || sock.readyState !== WebSocket.OPEN) return;
      relayPendingSubs.set(relayUrl, new Set<string>());
      const allKnownIds = Array.from(discoveredEventIds);
      const initToken = Math.random().toString(36).substring(2, 8);

      registerSubscription(sock, relayUrl, `roots_e_${initToken}`, { kinds: [1, 1111], '#e': allKnownIds, limit: 500 });
      registerSubscription(sock, relayUrl, `roots_E_${initToken}`, { kinds: [1, 1111], '#E': allKnownIds, limit: 500 });
      registerSubscription(sock, relayUrl, `roots_ids_${initToken}`, { kinds: [1, 1111], ids: allKnownIds, limit: 250 });

      if (authorPubkey) {
        registerSubscription(sock, relayUrl, `author_${initToken}`, { kinds: [1, 1111], authors: [authorPubkey], limit: 250 });
      }

      markRelayEoseIfReady(relayUrl);
    };

    const flushBatchedWalkIds = () => {
      batchTimer = null;
      if (!canKeepReconnecting()) return;
      if (pendingBatchIds.size === 0) return;

      const batch = Array.from(pendingBatchIds);
      pendingBatchIds.clear();

      const batchToken = `${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 6)}`;

      sockets.forEach((sock, relayUrl) => {
        if (sock.readyState === WebSocket.OPEN) {
          const subE = `walk_e_${batchToken}`;
          const subUpperE = `walk_E_${batchToken}`;
          const subIds = `walk_ids_${batchToken}`;

          registerSubscription(sock, relayUrl, subE, { kinds: [1, 1111], '#e': batch, limit: 500 });
          registerSubscription(sock, relayUrl, subUpperE, { kinds: [1, 1111], '#E': batch, limit: 500 });
          registerSubscription(sock, relayUrl, subIds, { kinds: [1, 1111], ids: batch, limit: 250 });
        }
      });
    };

    const scheduleWalkTargets = (targets: string[]) => {
      if (!canKeepReconnecting()) return;
      let addedAny = false;
      for (const rawId of targets) {
        const targetId = rawId.toLowerCase();
        if (!targetId || queuedWalkIds.has(targetId)) continue;
        queuedWalkIds.add(targetId);
        pendingBatchIds.add(targetId);
        addedAny = true;
      }

      if (addedAny && batchTimer === null) {
        batchTimer = setTimeout(flushBatchedWalkIds, BATCH_FLUSH_DELAY_MS);
      }
    };

    const acceptThreadEvent = (ev: any, eventRefTags: string[], relayUrl: string) => {
      if (!canKeepReconnecting()) return;
      const evId = ev.id.toLowerCase();
      parseAndAddBid({ ...ev, id: evId, pubkey: ev.pubkey.toLowerCase() }, relayUrl, seenEventIds);

      const newlyDiscovered = !discoveredEventIds.has(evId);
      discoveredEventIds.add(evId);

      scheduleWalkTargets([evId, ...eventRefTags]);

      if (newlyDiscovered && pendingByParentId.has(evId)) {
        const queued = pendingByParentId.get(evId) || [];
        pendingByParentId.delete(evId);
        for (const item of queued) {
          acceptThreadEvent(item.ev, extractEventRefTags(item.ev), item.relayUrl);
        }
      }
    };

    const connectRelay = (relayUrl: string, immediate = false) => {
      if (!canKeepReconnecting()) return;
      clearReconnectTimer(relayUrl);

      const existing = sockets.get(relayUrl);
      if (existing) {
        if (existing.readyState === WebSocket.OPEN) {
          sendRootSubscriptions(existing, relayUrl);
          return;
        }
        if (existing.readyState === WebSocket.CONNECTING) {
          return;
        }
        try {
          existing.close();
        } catch {
          // Safe close
        }
      }

      try {
        const ws = new WebSocket(relayUrl);
        sockets.set(relayUrl, ws);

        ws.onopen = () => {
          if (!canKeepReconnecting() || sockets.get(relayUrl) !== ws) {
            ws.close();
            return;
          }
          reconnectAttempts.set(relayUrl, 0);
          setRelaysStatus(prev => prev.map(r => r.url === relayUrl ? { ...r, connected: true, eoseReceived: false, error: undefined } : r));
          sendRootSubscriptions(ws, relayUrl);
          if (pendingBatchIds.size > 0 && batchTimer === null) {
            batchTimer = setTimeout(flushBatchedWalkIds, BATCH_FLUSH_DELAY_MS);
          }
        };

        ws.onmessage = (event) => {
          if (!canKeepReconnecting() || sockets.get(relayUrl) !== ws) return;
          try {
            const data = JSON.parse(event.data);
            if (!Array.isArray(data)) return;

            if (data[0] === 'EOSE' && typeof data[1] === 'string') {
              const subId = data[1];
              const subRelay = activeSubRelayMap.get(subId) || relayUrl;
              const pending = relayPendingSubs.get(subRelay);
              if (pending) {
                pending.delete(subId);
              }
              markRelayEoseIfReady(subRelay);
              return;
            }

            if (data[0] === 'EVENT' && data[2]) {
              const ev = data[2];
              if (!ev.id || !ev.pubkey) return;
              const evId = ev.id.toLowerCase();
              const eventRefTags = extractEventRefTags(ev);

              const belongsToThread =
                discoveredEventIds.has(evId) ||
                eventRefTags.some(refTag => discoveredEventIds.has(refTag));

              if (belongsToThread) {
                acceptThreadEvent(ev, eventRefTags, relayUrl);
              } else if (eventRefTags.length > 0 && !seenEventIds.has(evId)) {
                for (const refTag of eventRefTags) {
                  const list = pendingByParentId.get(refTag) || [];
                  if (!list.some(item => item.ev.id.toLowerCase() === evId)) {
                    list.push({ ev, relayUrl });
                    pendingByParentId.set(refTag, list);
                  }
                }
                scheduleWalkTargets(eventRefTags);
              }
            }
          } catch (e) {
            console.error("Error parsing WS message from", relayUrl, e);
          }
        };

        ws.onerror = (err) => {
          if (!canKeepReconnecting()) return;
          console.warn("Relay error:", relayUrl, err);
          setRelaysStatus(prev => prev.map(r => r.url === relayUrl ? { ...r, connected: false, error: 'Connection error' } : r));
          scheduleReconnect(relayUrl, immediate);
        };

        ws.onclose = () => {
          if (sockets.get(relayUrl) === ws) {
            sockets.delete(relayUrl);
          }
          setRelaysStatus(prev => prev.map(r => r.url === relayUrl ? { ...r, connected: false } : r));
          if (canKeepReconnecting()) {
            scheduleReconnect(relayUrl, immediate);
          }
        };
      } catch (e) {
        console.error("Failed to connect to relay", relayUrl, e);
        setRelaysStatus(prev => prev.map(r => r.url === relayUrl ? { ...r, connected: false, error: 'Connection failed' } : r));
        if (canKeepReconnecting()) {
          scheduleReconnect(relayUrl, immediate);
        }
      }
    };

    const scheduleReconnect = (relayUrl: string, immediate = false) => {
      if (!canKeepReconnecting()) return;
      clearReconnectTimer(relayUrl);

      if (immediate) {
        reconnectAttempts.set(relayUrl, 0);
        connectRelay(relayUrl, false);
        return;
      }

      const attempts = (reconnectAttempts.get(relayUrl) || 0) + 1;
      reconnectAttempts.set(relayUrl, attempts);

      const baseDelay = Math.min(1500 * Math.pow(1.5, Math.min(attempts - 1, 6)), 15000);
      const jitter = Math.random() * 800;
      const timer = setTimeout(() => {
        reconnectTimers.delete(relayUrl);
        if (canKeepReconnecting()) {
          connectRelay(relayUrl, false);
        }
      }, baseDelay + jitter);

      reconnectTimers.set(relayUrl, timer);
    };

    const addRelayToPool = (rawUrl: string) => {
      if (!canKeepReconnecting()) return;
      const normalized = normalizeRelayUrl(rawUrl);
      if (!normalized || activeRelayUrls.has(normalized)) return;
      activeRelayUrls.add(normalized);
      setRelaysStatus(prev =>
        prev.some(r => r.url === normalized)
          ? prev
          : [...prev, { url: normalized, connected: false, eoseReceived: false }]
      );
      connectRelay(normalized, false);
    };
    addRelayToPoolRef.current = addRelayToPool;

    const wakeUpAndAudit = () => {
      if (!canKeepReconnecting()) return;
      activeRelayUrls.forEach(relayUrl => {
        const ws = sockets.get(relayUrl);
        const isOpen = ws && ws.readyState === WebSocket.OPEN;
        const isConnecting = ws && ws.readyState === WebSocket.CONNECTING;

        if (!isOpen && !isConnecting) {
          clearReconnectTimer(relayUrl);
          connectRelay(relayUrl, true);
        } else if (isOpen && ws) {
          sendRootSubscriptions(ws, relayUrl);
        }
      });
    };

    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        wakeUpAndAudit();
      }
    };

    const onFocus = () => {
      wakeUpAndAudit();
    };

    const onOnline = () => {
      wakeUpAndAudit();
    };

    if (typeof window !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
      window.addEventListener('focus', onFocus);
      window.addEventListener('online', onOnline);
    }

    decodedRelaysRef.current.forEach(relayUrl => {
      addRelayToPool(relayUrl);
    });

    watchdogTimer = setInterval(() => {
      if (!canKeepReconnecting()) return;
      activeRelayUrls.forEach(relayUrl => {
        const ws = sockets.get(relayUrl);
        const isOpen = ws && ws.readyState === WebSocket.OPEN;
        const isConnecting = ws && ws.readyState === WebSocket.CONNECTING;
        if (!isOpen && !isConnecting && !reconnectTimers.has(relayUrl)) {
          scheduleReconnect(relayUrl, false);
        }
      });
    }, RELAY_WATCHDOG_INTERVAL_MS);

    heartbeatTimer = setInterval(() => {
      if (!canKeepReconnecting()) return;
      sockets.forEach((ws, relayUrl) => {
        if (ws.readyState === WebSocket.OPEN) {
          try {
            sendRootSubscriptions(ws, relayUrl);
          } catch {
            scheduleReconnect(relayUrl, true);
          }
        }
      });
    }, RELAY_HEARTBEAT_INTERVAL_MS);

    return () => {
      stopConnections();
      if (stopRelayConnectionsRef.current === stopConnections) {
        stopRelayConnectionsRef.current = null;
      }
      if (addRelayToPoolRef.current === addRelayToPool) {
        addRelayToPoolRef.current = null;
      }
    };
  }, [relaySessionKey, auctionFinalized]);

  // Discover NIP-65 (kind 10002) relays for the auctioneer and merge into the live pool
  useEffect(() => {
    if (!authorPubkey || liveCloseLockedRef.current || auctionFinalizedRef.current) return;

    let cancelled = false;
    const seeds = Array.from(new Set([...decodedRelaysRef.current, ...DEFAULT_RELAYS]));

    fetchNip65Relays(authorPubkey, seeds, () => cancelled || liveCloseLockedRef.current || auctionFinalizedRef.current)
      .then((discovered) => {
        if (cancelled || discovered.length === 0 || liveCloseLockedRef.current || auctionFinalizedRef.current) return;
        setDecodedRelays(prev => {
          const merged = Array.from(new Set([...prev, ...discovered]));
          decodedRelaysRef.current = merged;
          return merged.length === prev.length ? prev : merged;
        });
        for (const url of discovered) {
          addRelayToPoolRef.current?.(url);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [relaySessionKey, authorPubkey, auctionFinalized]);

  // Parse Nostr event content to extract bid amounts in satoshis across nested threads
  const parseAndAddBid = (ev: any, relayUrl: string, seenSet?: Set<string>) => {
    if (liveCloseLockedRef.current || auctionFinalizedRef.current) return;
    if (!ev || !ev.content || !ev.id || !ev.pubkey) return;
    const evId = ev.id.toLowerCase();
    if (seenSet && seenSet.has(evId)) return;
    if (seenSet) seenSet.add(evId);

    ensureMapRef<string, RawThreadEvent>(rawThreadEventsRef).set(evId, { ev, relayUrl });
    if (ensureSetRef<string>(rootIdsRef).has(evId)) return;

    const content = ev.content;
    const amount = extractSatsFromText(content, startingBidNumRef.current);

    if (amount && amount > 0) {
      const newBid: Bid = {
        id: evId,
        pubkey: ev.pubkey.toLowerCase(),
        content: content,
        amountSats: amount,
        createdAt: typeof ev.created_at === 'number' ? ev.created_at : Math.floor(Date.now() / 1000),
        relayUrl: relayUrl
      };

      const currentBids = ensureArrayRef<Bid>(bidsRef);
      if (currentBids.some(b => b.id === newBid.id)) return;
      const nextBids = [...currentBids, newBid].sort(compareBidsByAmount);
      bidsRef.current = nextBids;
      setBids(nextBids);
    }
  };

  const injectSimulatedBid = (sats: number, name: string) => {
    if (liveCloseLockedRef.current || auctionFinalizedRef.current) return;
    const fakeId = `sim_${Math.random().toString(16).substring(2, 10)}`;
    const fakePubkey = `npub1${name.toLowerCase()}000000000000000000000000000000000000000000`;
    const simulatedBid: Bid = {
      id: fakeId,
      pubkey: fakePubkey,
      content: `I am bidding ${sats.toLocaleString()} sats in this auction! Let's win this item.`,
      amountSats: sats,
      createdAt: Math.floor(Date.now() / 1000),
      relayUrl: decodedRelaysRef.current[0] || 'wss://relay.damus.io'
    };

    const simList = [...ensureArrayRef<Bid>(simulatedBidsRef), simulatedBid];
    simulatedBidsRef.current = simList;
    const baseBids = ensureArrayRef<Bid>(bidsRef).filter(b => !b.id.startsWith('sim_'));
    const nextBids = [...baseBids, ...simList].sort(compareBidsByAmount);
    bidsRef.current = nextBids;
    setBids(nextBids);
  };

  const generateShareUrl = () => {
    const url = new URL(window.location.origin + window.location.pathname);
    url.searchParams.set('nevent', neventInput);
    if (anchorInput.trim()) {
      url.searchParams.set('anchor', anchorInput.trim());
    }
    url.searchParams.set('start', startingBidInput);
    url.searchParams.set('block', targetBlockInput);
    return url.toString();
  };

  const copyShareLink = () => {
    navigator.clipboard.writeText(generateShareUrl());
    setCopiedLink(true);
    setTimeout(() => setCopiedLink(false), 2500);
  };

  const buildWitnessCommand = useCallback(() => {
    const parts = ['python3 nostrauction_witness.py'];
    if (anchorInput.trim()) {
      parts.push(`--anchor ${shellQuote(anchorInput.trim())}`);
    }
    const poll = parseNonNegativeInt(witnessPollSeconds, 120);
    if (poll !== 120) parts.push(`--poll-seconds ${poll}`);
    const logFile = (witnessLogPath || 'nostrauction_bids.jsonl').trim() || 'nostrauction_bids.jsonl';
    if (logFile !== 'nostrauction_bids.jsonl') parts.push(`--log ${shellQuote(logFile)}`);
    const maxHops = parseNonNegativeInt(witnessMaxHops, 0);
    if (maxHops > 0) parts.push(`--max-hops ${maxHops}`);
    const budget = Number(witnessSweepBudget);
    if (Number.isFinite(budget) && budget > 0 && budget !== 45) parts.push(`--sweep-budget ${budget}`);
    if (witnessNoNip65) parts.push('--no-nip65');
    if (witnessNoBell) parts.push('--no-bell');
    return parts.join(' ');
  }, [
    anchorInput,
    witnessLogPath,
    witnessMaxHops,
    witnessNoBell,
    witnessNoNip65,
    witnessPollSeconds,
    witnessSweepBudget,
  ]);

  const downloadWitnessScript = useCallback(() => {
    const source = buildWitnessScriptSource({
      nevent: neventInput.trim() || DEFAULT_TEST_NEVENT,
      startingBid: startingBidNum,
      targetBlock: targetBlockNum,
      relays: decodedRelaysRef.current,
    });
    const blob = new Blob([source], { type: 'text/x-python;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'nostrauction_witness.py';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }, [neventInput, startingBidNum, targetBlockNum]);

  const formatBtc = (sats: number) => {
    return (sats / 100000000).toFixed(8) + " BTC";
  };

  const formatBidNpub = (pubkey: string): string => {
    if (pubkey.startsWith('npub1')) return pubkey;
    if (/^[0-9a-fA-F]{64}$/.test(pubkey)) {
      try {
        return nip19.npubEncode(pubkey.toLowerCase());
      } catch {
        return pubkey;
      }
    }
    return pubkey;
  };

  const buildWinnerAnnouncementText = useCallback((winner: Bid | null, tied: Bid[]): string => {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const blockStampLine =
      closingBlockTimestamp !== null
        ? `Block ${targetBlockNum.toLocaleString()} timestamp: ${closingBlockTimestamp} (${new Date(closingBlockTimestamp * 1000).toLocaleString()} ${tz})`
        : null;
    const witnessLine = liveWitnessedAt
      ? `Live-witnessed WS arrival: ${new Date(liveWitnessedAt).toLocaleString()} (${tz})`
      : null;

    if (tied.length > 1) {
      const tieSats = tied[0].amountSats;
      const lines = [
        `Auction closed at Bitcoin block ${targetBlockNum.toLocaleString()} in a TIE!`,
        `Tied top bid: ${tieSats.toLocaleString()} sats (${formatBtc(tieSats)})`,
        `Tied winners (${tied.length}):`,
        ...tied.map((b, idx) => `${idx + 1}. nostr:${formatBidNpub(b.pubkey)} (bid: nostr:${b.id})`),
        `Tiebreaking terms will be set by the auctioneer outside the nsite.`,
      ];

      if (blockStampLine) lines.push(blockStampLine);
      if (witnessLine) lines.push(witnessLine);
      if (winnerDisplayedAt) {
        lines.push(`Outcome displayed: ${new Date(winnerDisplayedAt).toLocaleString()} (${tz})`);
      }

      lines.push('Live-Witnessed on https://nostrauction.shakespeare.wtf');
      return lines.join('\n');
    }

    if (!winner) return '';

    let winnerNpub = winner.pubkey;
    let hexPubkey = '';

    if (winner.pubkey.startsWith('npub1')) {
      try {
        const decoded = nip19.decode(winner.pubkey);
        if (decoded.type === 'npub' && typeof decoded.data === 'string') {
          hexPubkey = decoded.data;
        }
      } catch {
        // Keep raw npub string if decode fails
      }
    } else if (/^[0-9a-fA-F]{64}$/.test(winner.pubkey)) {
      hexPubkey = winner.pubkey.toLowerCase();
      try {
        winnerNpub = nip19.npubEncode(hexPubkey);
      } catch {
        winnerNpub = winner.pubkey;
      }
    }

    let winnerNeventRef = winner.id;
    try {
      winnerNeventRef = nip19.neventEncode({
        id: winner.id,
        ...(hexPubkey ? { author: hexPubkey } : {}),
        relays: decodedRelaysRef.current.slice(0, 3),
      });
    } catch {
      winnerNeventRef = winner.id;
    }

    const lines = [
      `Auction closed at Bitcoin block ${targetBlockNum.toLocaleString()}!`,
      `Winning bid: ${winner.amountSats.toLocaleString()} sats (${formatBtc(winner.amountSats)})`,
      `Winner: nostr:${winnerNpub}`,
      `Winning bid: nostr:${winnerNeventRef}`,
    ];

    if (blockStampLine) lines.push(blockStampLine);
    if (witnessLine) lines.push(witnessLine);
    if (winnerDisplayedAt) {
      lines.push(`Winner displayed: ${new Date(winnerDisplayedAt).toLocaleString()} (${tz})`);
    }

    lines.push('Live-Witnessed on https://nostrauction.shakespeare.wtf');
    return lines.join('\n');
  }, [closingBlockTimestamp, liveWitnessedAt, targetBlockNum, winnerDisplayedAt]);

  const copyWinnerAnnouncement = useCallback(async (winner: Bid | null, tied: Bid[]) => {
    const text = buildWinnerAnnouncementText(winner, tied);
    if (!text) return;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
      } else {
        throw new Error('Clipboard API unavailable');
      }
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
    }
    setCopiedAnnouncement(true);
    setTimeout(() => setCopiedAnnouncement(false), 2500);
  }, [buildWinnerAnnouncementText]);

  const truncatePubkey = (pubkey: string) => {
    if (!pubkey) return 'Unknown';
    if (pubkey.startsWith('npub1')) {
      return pubkey.substring(0, 8) + '...' + pubkey.substring(pubkey.length - 4);
    }
    try {
      const npub = nip19.npubEncode(pubkey);
      return npub.substring(0, 8) + '...' + npub.substring(npub.length - 4);
    } catch {
      return pubkey.substring(0, 8) + '...' + pubkey.substring(pubkey.length - 4);
    }
  };

  const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const isPostCloseAudit = currentBlockHeight !== null && currentBlockHeight >= targetBlockNum;
  const activeLogFile = (witnessLogPath || 'nostrauction_bids.jsonl').trim() || 'nostrauction_bids.jsonl';

  return (
    <div className="min-h-screen overflow-x-hidden bg-slate-950 text-slate-100 flex flex-col font-sans selection:bg-amber-500/30 selection:text-amber-200">

      {/* Top Bar Contract (stacked on mobile, single row on desktop) */}
      <header className="flex flex-col md:flex-row md:items-center md:justify-between gap-3 md:gap-8 px-4 sm:px-6 py-4 border-b border-slate-800/80 bg-slate-900/55 backdrop-blur-md sticky top-0 z-50">

        {/* Left group: Logo/wordmark + mobile Configure Auction button directly underneath */}
        <div className="flex flex-col items-start gap-2.5 min-w-0">
          <button
            type="button"
            onClick={() => toggleAuctionView('directory')}
            title="Switch to Auctions Directory"
            className="flex items-center gap-2.5 min-w-0 text-left cursor-pointer group"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              viewBox="0 0 64 64"
              width="64"
              height="64"
              className="w-8 h-8 rounded-[14px] shrink-0 group-hover:opacity-90 transition-opacity"
              aria-label="NostrAuction ostrich gavel icon"
            >
              <rect x="0" y="0" width="64" height="64" rx="14" fill="#EED9B5" />
              <ellipse cx="36.5" cy="29" rx="13" ry="10.5" fill="#1E2022" />
              <g transform="translate(13.5,18) rotate(-42)">
                <rect x="-1.1" y="1.8" width="2.2" height="14.5" rx="0.8" fill="#6D4C41" stroke="#3E2723" strokeWidth="0.7" />
                <rect x="-4.5" y="-1.8" width="9" height="3.6" rx="0.8" fill="#5D4037" stroke="#3E2723" strokeWidth="0.7" />
                <rect x="-5.5" y="-2.2" width="1.6" height="4.4" rx="0.5" fill="#4E342E" stroke="#3E2723" strokeWidth="0.7" />
                <rect x="3.9" y="-2.2" width="1.6" height="4.4" rx="0.5" fill="#4E342E" stroke="#3E2723" strokeWidth="0.7" />
              </g>
              <path
                d="M30 23 C25 22.5 19.5 23.5 18 26.5 C17 29 21 31.5 27.5 31.5 C31.5 31.5 33 26.5 30 23 Z"
                fill="#F5EFE0"
                stroke="#454A52"
                strokeWidth="1.1"
                strokeLinejoin="round"
              />
              <path
                d="M20.5 26.2 Q24.5 25.8 27.5 27.2"
                fill="none"
                stroke="#454A52"
                strokeWidth="1"
                strokeLinecap="round"
              />
              <path
                d="M33.5 25.5 C31.5 24 30.5 26.5 32.5 28 C31 29 32.5 31.5 34.5 30.5 C35.5 32.5 38 32.5 39 30.5 C41 31.5 42.5 29 41 28 C43 26.5 42 24 40 25.5 Z"
                fill="#F5EFE0"
                stroke="#1E2022"
                strokeWidth="1"
                strokeLinejoin="round"
              />
              <path
                d="M35 27 C36 22 40.5 19 37 14 C34.5 10.5 33.5 9 33.5 7 L37 7 C37 9 38 10.5 40.5 14 C44 19 39.5 22 38.5 27 Z"
                fill="#F5EFE0"
                stroke="#1E2022"
                strokeWidth="1.1"
                strokeLinejoin="round"
              />
              <path
                d="M39 5.8 Q45 5.8 46 7.4 Q45 9 39 8.8 Z"
                fill="#C9A9A6"
                stroke="#1E2022"
                strokeWidth="1"
                strokeLinejoin="round"
              />
              <path d="M39.5 7.4 L45.5 7.4" stroke="#1E2022" strokeWidth="0.8" strokeLinecap="round" />
              <path
                d="M31.5 8.5 Q29.5 7.5 31 6 Q30 4.2 32 4.5 Q32 2.5 34 3.5 Q35 1.8 36.5 3.5 Q39 3.5 39.5 6.5 Q39.5 9.5 36 9.8 Q32.5 9.8 31.5 8.5 Z"
                fill="#F5EFE0"
                stroke="#1E2022"
                strokeWidth="1.1"
                strokeLinejoin="round"
              />
              <circle cx="36.3" cy="6.2" r="1.5" fill="#1E2022" />
              <circle cx="36.7" cy="5.8" r="0.5" fill="#FFFFFF" />
              <path
                d="M7 36 L57 36 L53.5 59.5 Q53 60.5 52 60.5 L12 60.5 Q11 60.5 10.5 59.5 Z"
                fill="#655A4E"
                stroke="#807153"
                strokeWidth="1.1"
              />
              <rect x="5" y="33.5" width="54" height="4.8" rx="1.8" fill="#655A4E" stroke="#807153" strokeWidth="1.1" />
            </svg>
            <span className="text-base sm:text-lg font-bold tracking-tight text-white group-hover:text-amber-300 transition-colors">
              NostrAuction <span className="text-amber-400 font-mono text-[11px] sm:text-xs ml-1 px-1.5 sm:px-2 py-0.5 rounded bg-amber-500/10 border border-amber-500/20">AUCTION TERMINAL</span>
            </span>
          </button>

          {/* Mobile/tablet button group directly below logo/title, left-aligned */}
          <div className="flex md:hidden items-center gap-2">
            <button
              type="button"
              onClick={handleToggleSound}
              title={soundEnabled ? "Mute notification sound" : "Enable notification sound"}
              className="px-2.5 py-1.5 text-xs rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition-colors cursor-pointer"
            >
              {soundEnabled ? '🔔' : '🔕'}
            </button>
            <button
              type="button"
              onClick={() => {
                setModalTab('config');
                setShowTesterModal(true);
              }}
              disabled={auctionFinalized && wasLiveBeforeClose}
              className="flex items-center gap-2 px-3.5 py-1.5 text-xs font-semibold text-slate-900 bg-amber-400 hover:bg-amber-300 disabled:opacity-40 disabled:cursor-not-allowed rounded-lg transition-colors shadow-lg shadow-amber-400/10 cursor-pointer"
            >
              <Settings2 className="w-3.5 h-3.5" />
              Configure Auction
            </button>
          </div>
        </div>

        {/* Desktop navigation links */}
        <nav className="hidden md:flex items-center gap-6 text-sm font-medium text-slate-400">
          <a href="#auction-hero" className="hover:text-amber-400 transition-colors whitespace-nowrap shrink-0">Auction Details</a>
          <a href="#highest-bidder" className="hover:text-amber-400 transition-colors whitespace-nowrap shrink-0">Highest Bid</a>
          <a href="#live-bids" className="hover:text-amber-400 transition-colors whitespace-nowrap shrink-0">Bids</a>
          <a href="#relays" className="hover:text-amber-400 transition-colors whitespace-nowrap shrink-0">Relays</a>
          <a href="https://nostrauction.shakespeare.wtf/#/auctions" target="_blank" rel="noopener noreferrer" className="hover:text-amber-400 transition-colors whitespace-nowrap shrink-0">Live Auctions</a>
        </nav>

        {/* Desktop action button */}
        <div className="hidden md:flex items-center gap-3 shrink-0">
          <button
            type="button"
            onClick={handleToggleSound}
            title={soundEnabled ? "Mute notification sound" : "Enable notification sound"}
            className="px-3 py-2 text-xs rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition-colors cursor-pointer"
          >
            {soundEnabled ? '🔔' : '🔕'}
          </button>
          <button
            type="button"
            onClick={() => {
              setModalTab('config');
              setShowTesterModal(true);
            }}
            disabled={auctionFinalized && wasLiveBeforeClose}
            className="flex items-center gap-2 px-4 py-2 text-xs font-semibold text-slate-900 bg-amber-400 hover:bg-amber-300 disabled:opacity-40 disabled:cursor-not-allowed rounded-lg transition-colors shadow-lg shadow-amber-400/10 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Settings2 className="w-3.5 h-3.5" />
            Configure Auction
          </button>
        </div>

      </header>

      {/* Main Container */}
      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-8 flex flex-col gap-8">

        {/* Warning when exactly 1 block remains */}
        {currentBlockHeight !== null && currentBlockHeight === targetBlockNum - 1 && !auctionClosed && (
          <div className="rounded-xl bg-orange-950/60 border border-orange-500/50 p-4 flex items-start gap-3 text-xs font-mono text-orange-200 animate-pulse">
            <Bell className="w-5 h-5 text-orange-400 shrink-0 mt-0.5" />
            <div>
              <span className="font-bold uppercase tracking-wider text-orange-300 block mb-0.5">
                1 Block Remaining Until Closing Block {targetBlockNum.toLocaleString()}!
              </span>
              Keep this tab visible and focused in the foreground so the Mempool WebSocket can live-witness the closing block and lock in the final bids!
            </div>
          </div>
        )}

        {/* Warning when page was not live-witnessed in a foreground-focused tab prior to closing block */}
        {auctionClosed && !wasLiveBeforeClose && (
          <div className="rounded-xl bg-amber-950/50 border border-amber-500/40 p-4 flex items-start gap-3 text-xs font-mono text-amber-200">
            <ShieldAlert className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" />
            <div>
              <span className="font-bold uppercase tracking-wider text-amber-300 block mb-0.5">
                Not Live-Witnessed Prior to Block {targetBlockNum.toLocaleString()}
              </span>
              The closing block was already mined before this page loaded or the tab was not foreground-focused when the block arrived. Historical bid arrival times were not live-witnessed in real time — auctioneer judgment is advised.
            </div>
          </div>
        )}

        {/* Tied Winners Notification Banner */}
        {auctionClosed && wasLiveBeforeClose && auctionFinalized && isTiedAtClose && tiedAmountSats !== null && (
          <div className="rounded-2xl bg-gradient-to-r from-amber-950/80 via-slate-900 to-orange-950/50 border border-amber-500/50 p-6 shadow-2xl relative overflow-hidden animate-fade-in">
            <div className="absolute -right-10 -bottom-10 w-60 h-60 bg-amber-500/10 rounded-full blur-3xl pointer-events-none"></div>
            <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-6 relative z-10">
              <div className="flex items-start gap-4 min-w-0">
                <div className="w-12 h-12 rounded-xl bg-amber-500/20 border border-amber-500/40 flex items-center justify-center text-amber-300 shrink-0">
                  <Award className="w-6 h-6" />
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-2 text-xs font-semibold text-amber-300 font-mono uppercase tracking-wider mb-1">
                    <AlertCircle className="w-3.5 h-3.5" /> Tied Winners at Block {targetBlockNum.toLocaleString()}
                  </div>
                  <h2 className="text-xl font-bold text-white tracking-tight">
                    Tied Top Bid: {tiedAmountSats.toLocaleString()} sats ({formatBtc(tiedAmountSats)}) — {activeTiedBids.length} Tied Winners
                  </h2>
                  <p className="text-xs text-amber-200/90 mt-1 font-mono">
                    No single winner declared by bid order. Auctioneer sets tiebreak terms outside the nsite.
                  </p>
                  <div className="mt-2.5 space-y-1">
                    {activeTiedBids.map((tiedBid, idx) => (
                      <p key={tiedBid.id} className="text-xs sm:text-sm text-slate-300 font-mono break-words">
                        <span className="text-amber-300 font-semibold">Tied Winner #{idx + 1}:</span>{' '}
                        <span className="text-white">{truncatePubkey(tiedBid.pubkey)}</span>{' '}
                        · Note <span className="text-slate-400">{tiedBid.id.substring(0, 16)}...</span>
                      </p>
                    ))}
                  </div>
                  {closingBlockTimestamp !== null && (
                    <p className="text-[11px] text-amber-200/90 font-mono mt-1.5 break-words">
                      Block {targetBlockNum.toLocaleString()} timestamp: {closingBlockTimestamp} ({new Date(closingBlockTimestamp * 1000).toLocaleString()} {localTz})
                    </p>
                  )}
                  {liveWitnessedAt && (
                    <p className="text-[11px] text-slate-400 font-mono mt-0.5 break-words">
                      Live-witnessed WS arrival: {new Date(liveWitnessedAt).toLocaleString()} ({localTz})
                    </p>
                  )}
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-3 shrink-0">
                <button
                  type="button"
                  onClick={() => copyWinnerAnnouncement(null, activeTiedBids)}
                  className="flex items-center gap-2 px-4 py-2.5 text-xs font-semibold text-slate-950 bg-amber-400 hover:bg-amber-300 rounded-xl transition-colors shadow-lg shadow-amber-400/20 whitespace-nowrap cursor-pointer"
                >
                  {copiedAnnouncement ? (
                    <>
                      <Check className="w-3.5 h-3.5" /> Copied Tie Notice!
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" /> Copy Tie Notice
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Single Winner / Auction Closed Notification Banner */}
        {auctionClosed && wasLiveBeforeClose && auctionFinalized && !isTiedAtClose && displayedWinner && (
          <div className="rounded-2xl bg-gradient-to-r from-emerald-950/80 via-slate-900 to-amber-950/50 border border-emerald-500/40 p-6 shadow-2xl relative overflow-hidden animate-fade-in">
            <div className="absolute -right-10 -bottom-10 w-60 h-60 bg-emerald-500/10 rounded-full blur-3xl pointer-events-none"></div>
            <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-6 relative z-10">
              <div className="flex items-start gap-4 min-w-0">
                <div className="w-12 h-12 rounded-xl bg-emerald-500/20 border border-emerald-500/40 flex items-center justify-center text-emerald-400 shrink-0">
                  <Award className="w-6 h-6" />
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-2 text-xs font-semibold text-emerald-400 font-mono uppercase tracking-wider mb-1">
                    <CheckCircle2 className="w-3.5 h-3.5" /> Auction Concluded at Block {targetBlockNum}
                  </div>
                  <h2 className="text-xl font-bold text-white tracking-tight">
                    Winning Bid Confirmed: {displayedWinner.amountSats.toLocaleString()} sats ({formatBtc(displayedWinner.amountSats)})
                  </h2>
                  <p className="text-sm text-slate-300 mt-1 break-words">
                    Winner Npub: <span className="font-mono text-amber-300">{truncatePubkey(displayedWinner.pubkey)}</span> · Event ID: <span className="font-mono text-slate-400 text-xs">{displayedWinner.id.substring(0, 16)}...</span>
                  </p>
                  {closingBlockTimestamp !== null && (
                    <p className="text-[11px] text-emerald-200/90 font-mono mt-1.5 break-words">
                      Block {targetBlockNum.toLocaleString()} timestamp: {closingBlockTimestamp} ({new Date(closingBlockTimestamp * 1000).toLocaleString()} {localTz})
                    </p>
                  )}
                  {liveWitnessedAt && (
                    <p className="text-[11px] text-slate-400 font-mono mt-0.5 break-words">
                      Live-witnessed WS arrival: {new Date(liveWitnessedAt).toLocaleString()} ({localTz})
                    </p>
                  )}
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-3 shrink-0">
                <button
                  type="button"
                  onClick={() => copyWinnerAnnouncement(displayedWinner, [])}
                  className="flex items-center gap-2 px-4 py-2.5 text-xs font-semibold text-slate-950 bg-amber-400 hover:bg-amber-300 rounded-xl transition-colors shadow-lg shadow-amber-400/20 whitespace-nowrap cursor-pointer"
                >
                  {copiedAnnouncement ? (
                    <>
                      <Check className="w-3.5 h-3.5" /> Copied Announcement!
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" /> Copy Winner Announcement
                    </>
                  )}
                </button>
                <a
                  href={`https://njump.me/${encodeURIComponent(displayedWinner.id)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center gap-2 px-4 py-2.5 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-500 rounded-xl transition-colors shadow-lg shadow-emerald-600/20 whitespace-nowrap"
                >
                  View Winning Note on Njump <ExternalLink className="w-3.5 h-3.5" />
                </a>
              </div>
            </div>
          </div>
        )}

        {/* Hero Section: Auction Overview & Status */}
        <section id="auction-hero" className="grid grid-cols-1 lg:grid-cols-3 gap-6 items-stretch">

          {/* Left 2 Cols: Auction Details Card */}
          <div className="lg:col-span-2 rounded-2xl bg-slate-900/80 border border-slate-800/80 p-6 md:p-8 flex flex-col justify-between shadow-xl relative overflow-hidden">
            <div className="absolute top-0 right-0 w-96 h-96 bg-amber-500/5 rounded-full blur-3xl pointer-events-none"></div>

            <div>
              <div className="flex items-center justify-between gap-4 mb-4">
                <div className="flex items-center gap-2 text-xs font-medium text-slate-400 font-mono">
                  <span>AUCTION EVENT (NEVENT)</span>
                </div>
                <div className={`px-2.5 py-1 rounded-full text-xs font-semibold font-mono flex items-center gap-1.5 ${
                  auctionClosed ? 'bg-amber-500/10 text-amber-400 border border-amber-500/30' : 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/30'
                }`}>
                  <span className={`w-2 h-2 rounded-full ${auctionClosed ? 'bg-amber-400' : 'bg-emerald-400 animate-pulse'}`}></span>
                  {auctionClosed ? 'CLOSED (BLOCK REACHED)' : 'LIVE AUCTION'}
                </div>
              </div>

              <h1 className="text-2xl sm:text-3xl font-bold text-white tracking-tight mb-3">
                Nostr Nsite Bitcoin Auction
              </h1>

              <p className="text-sm text-slate-400 font-mono break-all bg-slate-950/60 p-3 rounded-xl border border-slate-800/60 mb-6">
                {neventInput}
              </p>

              {/* Specs Grid */}
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-4 mb-6">
                <div className="bg-slate-950/50 p-4 rounded-xl border border-slate-800/60">
                  <span className="text-xs text-slate-400 font-mono block mb-1">Starting Bid</span>
                  <span className="text-lg font-bold text-white font-mono tabular-nums">
                    {startingBidNum.toLocaleString()} <span className="text-xs font-normal text-amber-400">sats</span>
                  </span>
                </div>

                <div className="bg-slate-950/50 p-4 rounded-xl border border-slate-800/60">
                  <span className="text-xs text-slate-400 font-mono block mb-1">Closing Block Height</span>
                  <span className="text-lg font-bold text-amber-400 font-mono tabular-nums">
                    {targetBlockNum.toLocaleString()}
                  </span>
                </div>

                <div className="bg-slate-950/50 p-4 rounded-xl border border-slate-800/60 col-span-2 sm:col-span-1">
                  <span className="text-xs text-slate-400 font-mono block mb-1">Qualifying Amount Mentions</span>
                  <span className="text-lg font-bold text-white font-mono tabular-nums">
                    {validBids.length}
                  </span>
                </div>
              </div>
            </div>

            {/* Action Bar */}
            <div className="flex flex-wrap items-center justify-between gap-4 pt-4 border-t border-slate-800/60">
              <div className="flex items-center gap-2 text-xs text-slate-400 font-mono">
                <Terminal className="w-4 h-4 text-amber-400" />
                <span>Decoded Event ID: <span className="text-slate-200">{decodedEventId.substring(0, 12)}...</span></span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={copyShareLink}
                  className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg transition-colors border border-slate-700"
                >
                  {copiedLink ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                  {copiedLink ? 'Copied Share URL!' : 'Share Nsite URL'}
                </button>
                <a
                  href={`https://njump.me/${encodeURIComponent(neventInput.trim() || DEFAULT_TEST_NEVENT)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg transition-colors border border-slate-700"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  Open on Njump
                </a>
              </div>
            </div>

          </div>

          {/* Right Col: Mempool.space Block Height Tracker */}
          <div className="rounded-2xl bg-slate-900/80 border border-slate-800/80 p-6 flex flex-col justify-between shadow-xl">
            <div>
              <div className="flex items-center justify-between mb-4">
                <span className="text-xs font-medium text-slate-400 font-mono uppercase tracking-wider flex items-center gap-1.5">
                  <Clock className="w-3.5 h-3.5 text-amber-400" /> Bitcoin Block Height
                </span>
                <div className="flex items-center gap-2">
                  <span className={`text-xs font-mono px-2 py-0.5 rounded border ${
                    wsBlockConnected
                      ? 'text-emerald-400 bg-emerald-500/10 border-emerald-500/20'
                      : 'text-amber-400 bg-amber-500/10 border-amber-500/20'
                  }`}>
                    {wsBlockConnected ? 'WS STREAM LIVE' : 'WS RECONNECTING'}
                  </span>
                  <button
                    type="button"
                    onClick={fetchBlockHeight}
                    title="Refresh block height from mempool.space"
                    className="p-1 rounded-md bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 transition-colors cursor-pointer"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${isLiveBlockFetching ? 'animate-spin text-amber-400' : ''}`} />
                  </button>
                </div>
              </div>

              <div className="bg-slate-950/70 p-5 rounded-xl border border-slate-800/80 mb-4 text-center">
                <span className="text-xs text-slate-400 font-mono block mb-1">Current Chain Tip</span>
                <div className="text-3xl font-bold font-mono text-white tabular-nums tracking-tight">
                  {currentBlockHeight !== null ? `${currentBlockHeight.toLocaleString()}` : 'Syncing...'}
                </div>
                <div className="text-xs text-slate-400 mt-2 font-mono">
                  {currentBlockHeight === null ? (
                    <span>Syncing with mempool.space...</span>
                  ) : auctionClosed ? (
                    <span className="text-amber-400 font-semibold">Auction Closed (Target Reached)</span>
                  ) : (
                    <span>Blocks Remaining: <strong className="text-amber-400">{(targetBlockNum - currentBlockHeight).toLocaleString()}</strong></span>
                  )}
                </div>
              </div>

              <div className="bg-slate-950/40 p-4 rounded-xl border border-slate-800/60 space-y-2 text-xs font-mono text-slate-400">
                <div className="flex justify-between">
                  <span>Stream</span>
                  <span className="text-amber-400">wss://mempool.space/api/v1/ws</span>
                </div>
                <div className="flex justify-between">
                  <span>Fallback (REST API) Poll Interval</span>
                  <span className="text-slate-200">{BLOCK_POLL_INTERVAL_MS / 1000}s</span>
                </div>
                <div className="flex justify-between">
                  <span>Last Block / Stream Sync</span>
                  <span className="text-slate-200 tabular-nums">
                    {lastSyncedAt ? new Date(lastSyncedAt * 1000).toLocaleTimeString() : 'Never'}
                  </span>
                </div>
              </div>
            </div>

            <div className="text-[11px] text-slate-400 font-mono pt-4 text-center">
              Mempool WS: {wsBlockConnected ? 'Connected ⚡' : (blockFetchError || 'Reconnecting...')}
            </div>
          </div>

        </section>

        {/* Highest Bidder Showcase */}
        <section id="highest-bidder" className="rounded-2xl bg-gradient-to-r from-slate-900 via-slate-900 to-amber-950/20 border border-amber-500/30 p-6 md:p-8 shadow-2xl">
          <div className="flex items-center justify-between mb-6">
            <div className="flex items-center gap-2">
              <div className="w-8 h-8 rounded-lg bg-amber-500/20 border border-amber-500/40 flex items-center justify-center text-amber-400">
                <Zap className="w-4 h-4" />
              </div>
              <h2 className="text-lg font-bold text-white tracking-tight">Current Highest Bidder</h2>
            </div>
          </div>

          {(isTiedAtClose || isTiedLive) && tiedAmountSats !== null ? (
            <div className="bg-amber-950/30 border border-amber-500/30 rounded-xl p-5 space-y-3">
              <div className="text-2xl sm:text-3xl font-bold font-mono text-amber-300 tabular-nums tracking-tight">
                {tiedAmountSats.toLocaleString()} <span className="text-base font-normal text-slate-300">sats</span>
                <span className="text-xs font-normal text-amber-200 ml-3">TIED ({activeTiedBids.length} bids)</span>
              </div>
              <p className="text-xs sm:text-sm text-amber-100/90 font-mono">
                {isTiedAtClose
                  ? `Tied winners marked at block ${targetBlockNum.toLocaleString()}. Set tiebreaking terms outside the nsite.`
                  : `Live tie at ${tiedAmountSats.toLocaleString()} sats before block ${targetBlockNum.toLocaleString()}.`}
              </p>
              <div className="space-y-1.5 pt-1">
                {activeTiedBids.map((tiedBid, idx) => (
                  <div key={tiedBid.id} className="text-xs font-mono text-slate-300 flex flex-wrap items-center justify-between gap-2 bg-slate-950/50 px-3 py-2 rounded-lg border border-slate-800/80">
                    <span>
                      <strong className="text-amber-300">#{idx + 1} Tied:</strong> {truncatePubkey(tiedBid.pubkey)} · {tiedBid.content}
                    </span>
                    <a
                      href={`https://njump.me/${encodeURIComponent(tiedBid.id)}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-amber-400 hover:text-amber-300 flex items-center gap-1 shrink-0"
                    >
                      Inspect Note <ExternalLink className="w-3 h-3" />
                    </a>
                  </div>
                ))}
              </div>
            </div>
          ) : showcaseBid ? (
            <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-6">
              <div className="space-y-3 flex-1">
                <div className="text-3xl sm:text-4xl font-bold font-mono text-amber-400 tabular-nums tracking-tight">
                  {(showcaseBid as Bid).amountSats.toLocaleString()} <span className="text-lg font-normal text-slate-300">sats</span>
                  <span className="text-sm font-normal text-slate-400 ml-3">({formatBtc((showcaseBid as Bid).amountSats)})</span>
                </div>
                <p className="text-sm text-slate-300 bg-slate-950/60 p-4 rounded-xl border border-slate-800/80 italic font-mono">
                  "{(showcaseBid as Bid).content}"
                </p>
                <div className="flex flex-wrap items-center gap-4 text-xs text-slate-400 font-mono">
                  <span>Bidder: <strong className="text-slate-200">{truncatePubkey((showcaseBid as Bid).pubkey)}</strong></span>
                  <span>·</span>
                  <span>Relay: <strong className="text-slate-200">{(showcaseBid as Bid).relayUrl.replace('wss://', '')}</strong></span>
                  <span>·</span>
                  <span>Time: <strong className="text-slate-200">{new Date((showcaseBid as Bid).createdAt * 1000).toLocaleTimeString()}</strong></span>
                </div>
              </div>

              <div className="shrink-0">
                <a
                  href={`https://njump.me/${encodeURIComponent((showcaseBid as Bid).id)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="px-4 py-2 text-xs font-medium text-slate-300 bg-slate-800 hover:bg-slate-700 rounded-lg transition-colors border border-slate-700 flex items-center gap-1.5"
                >
                  Inspect Note <ExternalLink className="w-3 h-3" />
                </a>
              </div>
            </div>
          ) : (
            <div className="text-center py-12 bg-slate-950/40 rounded-xl border border-slate-800/60">
              <AlertCircle className="w-8 h-8 text-amber-400 mx-auto mb-3 opacity-80" />
              <p className="text-sm font-medium text-slate-300">No sat amounts at or above {startingBidNum.toLocaleString()} sats spotted in the thread yet.</p>
              <p className="text-xs text-slate-400 mt-1 font-mono">Waiting for relay replies or use the tester panel to simulate bids.</p>
              <button
                onClick={() => injectSimulatedBid(275000, "Satoshi")}
                disabled={liveCloseLockedRef.current || auctionFinalized}
                className="mt-4 px-4 py-2 text-xs font-semibold text-slate-900 bg-amber-400 hover:bg-amber-300 disabled:opacity-40 disabled:cursor-not-allowed rounded-lg transition-colors shadow-lg"
              >
                Simulate First Bid (275,000 sats)
              </button>
            </div>
          )}
        </section>

        {/* Bid Leaderboard & Relay Status Grid */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-8 items-start">

          {/* Left 2 Cols: Bids Ranked by Amount */}
          <section id="live-bids" className="lg:col-span-2 rounded-2xl bg-slate-900/80 border border-slate-800/80 p-6 md:p-8 shadow-xl">
            <div className="flex items-center justify-between mb-6">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-lg bg-slate-800 border border-slate-700 flex items-center justify-center text-amber-400">
                  <Radio className="w-4 h-4 animate-pulse" />
                </div>
                <h2 className="text-lg font-bold text-white tracking-tight">Relay Bids (Sorted by Amount)</h2>
              </div>
              <span className="text-xs font-mono text-slate-400 bg-slate-800 px-3 py-1 rounded-full">
                {sortedBids.length} Notes With Amounts
              </span>
            </div>

            {sortedBids.length > 0 ? (
              <div className="space-y-3 md:max-h-[500px] md:overflow-y-auto md:pr-2">
                {sortedBids.map((bid) => {
                  const isAfterCutoff = effectiveCutoffTimestamp !== null && bid.createdAt > effectiveCutoffTimestamp;
                  const isValid = bid.amountSats >= startingBidNum && !isAfterCutoff;
                  const isTiedWinnerBid = (isTiedAtClose || isTiedLive) && activeTiedBids.some(tb => tb.id === bid.id);
                  const isHighest = !(isTiedAtClose || isTiedLive) && displayedWinner && displayedWinner.id === bid.id;
                  return (
                    <div
                      key={bid.id}
                      className={`p-4 rounded-xl border transition-all ${
                        isTiedWinnerBid
                          ? 'bg-amber-500/15 border-amber-400/50 shadow-lg shadow-amber-500/10'
                          : isHighest
                            ? 'bg-amber-500/10 border-amber-500/40 shadow-lg shadow-amber-500/5'
                            : isValid
                              ? 'bg-slate-950/60 border-slate-800/80 hover:border-slate-700'
                              : 'bg-slate-950/30 border-slate-900 opacity-60'
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                        <div className="flex flex-wrap items-center gap-2 min-w-0">
                          <span className="font-mono text-xs text-amber-400 font-semibold">{truncatePubkey(bid.pubkey)}</span>
                          <span className="text-slate-600">·</span>
                          <span className="font-mono text-xs text-slate-400">{new Date(bid.createdAt * 1000).toLocaleTimeString()}</span>
                        </div>
                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                          {isTiedWinnerBid && (
                            <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-amber-300 text-slate-950 uppercase tracking-wider">
                              {isTiedAtClose ? 'Tied Winner' : 'Tied'}
                            </span>
                          )}
                          {isHighest && (
                            <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-amber-400 text-slate-950 uppercase tracking-wider">
                              Highest
                            </span>
                          )}
                          {isAfterCutoff && (
                            <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-rose-500/20 text-rose-300 border border-rose-500/30 uppercase tracking-wider">
                              Post-Block
                            </span>
                          )}
                          <span className={`font-mono text-sm font-bold tabular-nums ${isValid ? 'text-white' : 'text-slate-400'}`}>
                            {bid.amountSats.toLocaleString()} sats
                          </span>
                        </div>
                      </div>
                      <p className="text-sm text-slate-300 font-mono break-words">
                        {bid.content}
                      </p>
                      <div className="flex flex-wrap items-center justify-between gap-2 mt-3 pt-2 border-t border-slate-800/50 text-[11px] font-mono text-slate-400">
                        <span className="break-all">Relay: {bid.relayUrl.replace('wss://', '')}</span>
                        <a href={`https://njump.me/${encodeURIComponent(bid.id)}`} target="_blank" rel="noopener noreferrer" className="hover:text-amber-400 transition-colors flex items-center gap-1 shrink-0">
                          Note ID: {bid.id.substring(0, 8)}... <ExternalLink className="w-3 h-3" />
                        </a>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="text-center py-16 bg-slate-950/40 rounded-xl border border-slate-800/60">
                <Radio className="w-8 h-8 text-slate-600 mx-auto mb-3 animate-spin" />
                <p className="text-sm text-slate-400">Listening to relay websockets for incoming bids...</p>
              </div>
            )}
          </section>

          {/* Right Col: Relay Connections Health */}
          <section id="relays" className="rounded-2xl bg-slate-900/80 border border-slate-800/80 p-6 shadow-xl">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-sm font-bold text-white tracking-tight uppercase font-mono">Connected Relays</h2>
              <span className="text-xs font-mono text-slate-400">{connectedRelays.length}/{relaysStatus.length} Online</span>
            </div>

            <div className="space-y-3 mb-6">
              {relaysStatus.map(relay => (
                <div key={relay.url} className="bg-slate-950/60 p-3 rounded-xl border border-slate-800/80 flex items-center justify-between">
                  <div className="flex items-center gap-2.5 truncate">
                    <span className={`w-2.5 h-2.5 rounded-full shrink-0 ${relay.connected ? 'bg-emerald-400 animate-pulse' : 'bg-rose-500'}`}></span>
                    <span className="text-xs font-mono text-slate-300 truncate">{relay.url.replace('wss://', '')}</span>
                  </div>
                  <span className={`text-[11px] font-mono shrink-0 ml-2 ${relay.connected ? 'text-emerald-400' : 'text-rose-400'}`}>
                    {relay.connected ? 'Online' : 'Offline'}
                  </span>
                </div>
              ))}
            </div>

            <div className="bg-amber-500/10 border border-amber-500/20 p-4 rounded-xl">
              <h3 className="text-xs font-bold text-amber-400 font-mono mb-1 uppercase">Testing Guide</h3>
              <p className="text-xs text-slate-300 leading-relaxed">
                You can inject test bids or customize the auction parameters at any time using the configuration panel.
              </p>
              <button
                onClick={() => {
                  setModalTab('config');
                  setShowTesterModal(true);
                }}
                disabled={auctionFinalized && wasLiveBeforeClose}
                className="mt-3 w-full py-2 text-xs font-semibold text-slate-900 bg-amber-400 hover:bg-amber-300 disabled:opacity-40 disabled:cursor-not-allowed rounded-lg transition-colors shadow-md"
              >
                Open Testing Panel
              </button>
            </div>
          </section>

        </div>

      </main>

      {/* Configuration, Tester & Terminal Witness Modal */}
      {showTesterModal && (
        <div className="fixed inset-0 z-50 overflow-y-auto bg-slate-950/80 backdrop-blur-sm p-4 flex items-start sm:items-center justify-center">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl max-w-lg w-full max-h-[calc(100dvh-2rem)] overflow-y-auto my-auto p-4 sm:p-6 shadow-2xl relative">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-base sm:text-lg font-bold text-white flex items-center gap-2">
                {modalTab === 'config' ? (
                  <>
                    <Settings2 className="w-5 h-5 text-amber-400 shrink-0" /> Configure & Test
                  </>
                ) : (
                  <>
                    <Terminal className="w-5 h-5 text-amber-400 shrink-0" /> Terminal Witness
                  </>
                )}
              </h3>
              <button
                type="button"
                onClick={() => setShowTesterModal(false)}
                aria-label="Close modal"
                className="text-slate-400 hover:text-white font-mono text-sm p-1 cursor-pointer"
              >
                ✕
              </button>
            </div>

            {/* Modal Tabs */}
            <div className="grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-slate-950 border border-slate-800 mb-4">
              <button
                type="button"
                onClick={() => setModalTab('config')}
                className={`py-2 px-3 rounded-lg text-xs font-mono font-semibold transition-colors cursor-pointer ${
                  modalTab === 'config'
                    ? 'bg-amber-400 text-slate-950'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Configure & Test
              </button>
              <button
                type="button"
                onClick={() => setModalTab('witness')}
                className={`py-2 px-3 rounded-lg text-xs font-mono font-semibold transition-colors cursor-pointer ${
                  modalTab === 'witness'
                    ? 'bg-amber-400 text-slate-950'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Terminal Witness
              </button>
            </div>

            {modalTab === 'config' ? (
              <>
                <div className="space-y-3 sm:space-y-4">
                  {/* Live-Witness Warning */}
                  <div className="bg-amber-500/10 border border-amber-500/40 rounded-xl p-3 sm:p-4 space-y-2">
                    <div className="flex items-center gap-2 text-amber-400 font-bold text-xs sm:text-sm">
                      <span>⚠</span>
                      <span>KEEP THIS TAB FOCUSED IN FOREGROUND FOR LIVE-WITNESSED CLOSE</span>
                    </div>
                    <p className="text-xs text-amber-100/90 leading-relaxed">
                      Nostr relay connections automatically reconnect in the background, so backgrounded tabs will still catch up on bids. However, to lock in <strong>Live-Witnessed</strong> finalization at the closing block, keep this tab visible and focused in the foreground when the Mempool WebSocket delivers the closing block.
                    </p>
                    <ul className="list-disc pl-5 space-y-1 text-xs text-amber-100/90 leading-relaxed">
                      <li>Keep this tab visible and focused (`visibilityState === 'visible'` and `hasFocus()`) when the closing block is mined.</li>
                      <li>Avoid refreshing the tab around the closing block.</li>
                      <li>Check the Mempool WS status so block events arrive live.</li>
                    </ul>
                    <p className="text-xs text-amber-200 font-semibold leading-relaxed">
                      If you open or reload after the closing block is already mined, or if the tab is not foreground-focused when the block arrives, it cannot be marked Live-Witnessed.
                    </p>
                  </div>

                  <div>
                    <label className="block text-xs font-mono text-slate-300 mb-1">Auction Event (nevent / note1 / ID)</label>
                    <input
                      type="text"
                      value={neventInput}
                      onChange={e => setNeventInput(e.target.value)}
                      className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2 text-sm font-mono text-slate-100 focus:outline-none focus:border-amber-500"
                    />
                  </div>

                  <div>
                    {!showAnchorField && !anchorInput.trim() ? (
                      <button
                        type="button"
                        onClick={() => setShowAnchorField(true)}
                        className="text-xs font-mono text-amber-400 hover:text-amber-300 transition-colors cursor-pointer"
                      >
                        + Also track another note
                      </button>
                    ) : (
                      <div>
                        <div className="flex items-center justify-between mb-1">
                          <label className="block text-xs font-mono text-slate-300">Also Track Another Note (Optional)</label>
                          <button
                            type="button"
                            onClick={() => {
                              setAnchorInput('');
                              setShowAnchorField(false);
                            }}
                            className="text-[11px] font-mono text-slate-400 hover:text-slate-200 cursor-pointer"
                          >
                            Remove
                          </button>
                        </div>
                        <input
                          type="text"
                          value={anchorInput}
                          onChange={e => setAnchorInput(e.target.value)}
                          placeholder="Paste another nevent, note1, or event ID"
                          className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2 text-sm font-mono text-slate-100 focus:outline-none focus:border-amber-500"
                        />
                      </div>
                    )}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 sm:gap-4">
                    <div>
                      <label className="block text-xs font-mono text-slate-300 mb-1">Starting Bid (sats)</label>
                      <input
                        type="number"
                        min={0}
                        value={startingBidInput}
                        onChange={e => setStartingBidInput(e.target.value)}
                        className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2 text-sm font-mono text-slate-100 focus:outline-none focus:border-amber-500"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-mono text-slate-300 mb-1">Closing Block Height</label>
                      <input
                        type="number"
                        min={0}
                        value={targetBlockInput}
                        onChange={e => setTargetBlockInput(e.target.value)}
                        className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2 text-sm font-mono text-slate-100 focus:outline-none focus:border-amber-500"
                      />
                    </div>
                  </div>

                  {/* Quick Test Case Loader */}
                  <div className="bg-slate-950/50 p-3.5 sm:p-4 rounded-xl border border-slate-800/80">
                    <span className="text-xs font-mono text-amber-400 block mb-2 font-semibold">⚡ Load User Test Case</span>
                    <button
                      type="button"
                      onClick={() => {
                        setNeventInput(DEFAULT_TEST_NEVENT);
                        setAnchorInput('');
                        setShowAnchorField(false);
                        setStartingBidInput(String(DEFAULT_STARTING_BID));
                        setTargetBlockInput(String(DEFAULT_TARGET_BLOCK));
                        setShowTesterModal(false);
                      }}
                      className="w-full py-2 px-3 bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 text-xs font-mono rounded-lg border border-amber-500/30 transition-colors text-left flex items-center justify-between cursor-pointer"
                    >
                      <span>Test Event {DEFAULT_TARGET_BLOCK} ({DEFAULT_STARTING_BID.toLocaleString()} sats)</span>
                      <span className="text-amber-400">Load →</span>
                    </button>
                  </div>

                  {/* Simulate Incoming Bids */}
                  <div className="bg-slate-950/50 p-3.5 sm:p-4 rounded-xl border border-slate-800/80">
                    <span className="text-xs font-mono text-slate-300 block mb-2 font-semibold">Simulate Incoming Relay Bid</span>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          injectSimulatedBid(320000, "CyberSatoshi");
                        }}
                        disabled={liveCloseLockedRef.current || auctionFinalized}
                        className="py-2 px-3 bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-200 text-xs font-mono rounded-lg transition-colors text-center cursor-pointer"
                      >
                        Bid 320,000 sats
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          injectSimulatedBid(400000, "LightningWhale");
                        }}
                        disabled={liveCloseLockedRef.current || auctionFinalized}
                        className="py-2 px-3 bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-200 text-xs font-mono rounded-lg transition-colors text-center cursor-pointer"
                      >
                        Bid 400,000 sats
                      </button>
                    </div>
                  </div>
                </div>

                <div className="sticky bottom-0 flex items-center justify-end gap-3 mt-4 sm:mt-6 pt-3 sm:pt-4 pb-1 border-t border-slate-800 bg-slate-900">
                  <button
                    type="button"
                    onClick={() => setShowTesterModal(false)}
                    className="px-4 py-2 text-xs font-semibold text-slate-300 bg-slate-800 hover:bg-slate-700 rounded-xl transition-colors cursor-pointer"
                  >
                    Close
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setShowTesterModal(false);
                      const url = new URL(window.location.href);
                      url.searchParams.set('nevent', neventInput);
                      if (anchorInput.trim()) {
                        url.searchParams.set('anchor', anchorInput.trim());
                      } else {
                        url.searchParams.delete('anchor');
                      }
                      url.searchParams.set('start', startingBidInput);
                      url.searchParams.set('block', targetBlockInput);
                      window.history.pushState({}, '', url.toString());
                    }}
                    className="px-4 py-2 text-xs font-semibold text-slate-950 bg-amber-400 hover:bg-amber-300 rounded-xl transition-colors shadow-lg cursor-pointer"
                  >
                    Apply & Update Nsite
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="space-y-4">
                  {/* Status Strip */}
                  <div className="rounded-xl bg-slate-950/70 border border-slate-800 p-3.5 space-y-2 text-xs font-mono">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-400">Mode</span>
                      <span className={`px-2 py-0.5 rounded border font-semibold ${
                        isPostCloseAudit
                          ? 'text-amber-300 bg-amber-500/10 border-amber-500/30'
                          : 'text-emerald-300 bg-emerald-500/10 border-emerald-500/30'
                      }`}>
                        {isPostCloseAudit ? 'Post-Close Audit' : 'Live Witness'}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-400">Closing Block</span>
                      <span className="text-slate-100">{targetBlockNum.toLocaleString()}</span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-400">Starting Bid</span>
                      <span className="text-slate-100">{startingBidNum.toLocaleString()} sats</span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-400">Baked Relays</span>
                      <span className="text-amber-300">{decodedRelays.length} relays</span>
                    </div>
                  </div>

                  {/* Primary Download CTA */}
                  <button
                    type="button"
                    onClick={downloadWitnessScript}
                    className="w-full py-2.5 px-4 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 text-xs font-mono font-bold flex items-center justify-center gap-2 transition-colors shadow-lg cursor-pointer"
                  >
                    <Download className="w-4 h-4" />
                    Download nostrauction_witness.py
                  </button>

                  {/* Short override hint (defaults are baked into the downloaded script) */}
                  <div className="rounded-xl bg-slate-950 border border-slate-800 px-3 py-2 text-[11px] font-mono text-slate-300 overflow-x-auto whitespace-nowrap">
                    Run: <span className="text-amber-300">{buildWitnessCommand()}</span>
                  </div>

                  {/* Optional Flags */}
                  <div className="rounded-xl bg-slate-950/50 border border-slate-800/80 p-3.5 space-y-3">
                    <span className="text-xs font-mono text-slate-300 font-semibold block">Optional Flags</span>
                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                      <div>
                        <label className="block text-[11px] font-mono text-slate-400 mb-1">Poll (sec)</label>
                        <input
                          type="number"
                          min={0}
                          value={witnessPollSeconds}
                          onChange={e => setWitnessPollSeconds(e.target.value)}
                          className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs font-mono text-slate-100"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-mono text-slate-400 mb-1">Max Hops (0=all)</label>
                        <input
                          type="number"
                          min={0}
                          value={witnessMaxHops}
                          onChange={e => setWitnessMaxHops(e.target.value)}
                          className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs font-mono text-slate-100"
                        />
                      </div>
                      <div className="col-span-2 sm:col-span-1">
                        <label className="block text-[11px] font-mono text-slate-400 mb-1">Budget (sec)</label>
                        <input
                          type="number"
                          min={1}
                          value={witnessSweepBudget}
                          onChange={e => setWitnessSweepBudget(e.target.value)}
                          className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs font-mono text-slate-100"
                        />
                      </div>
                    </div>
                    <div>
                      <label className="block text-[11px] font-mono text-slate-400 mb-1">JSONL Log File</label>
                      <input
                        type="text"
                        value={witnessLogPath}
                        onChange={e => setWitnessLogPath(e.target.value)}
                        className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs font-mono text-slate-100"
                      />
                    </div>
                    <div className="flex flex-wrap items-center gap-4 pt-1 text-xs font-mono text-slate-300">
                      <label className="flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={witnessNoBell}
                          onChange={e => setWitnessNoBell(e.target.checked)}
                          className="rounded border-slate-700 bg-slate-900 text-amber-400"
                        />
                        <span>--no-bell</span>
                      </label>
                      <label className="flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={witnessNoNip65}
                          onChange={e => setWitnessNoNip65(e.target.checked)}
                          className="rounded border-slate-700 bg-slate-900 text-amber-400"
                        />
                        <span>--no-nip65</span>
                      </label>
                    </div>
                  </div>

                  {/* Audit & Log Hint */}
                  <div className="rounded-xl bg-slate-950/40 border border-slate-800/60 p-3 text-[11px] font-mono text-slate-400 space-y-1">
                    <p>Baked NIP-65 relays are a point-in-time snapshot from this session; the script still queries kind 10002 live unless <span className="text-slate-200">--no-nip65</span> is set.</p>
                    <p>Live log check: <span className="text-amber-300">tail -f {shellQuote(activeLogFile)}</span></p>
                  </div>
                </div>

                <div className="sticky bottom-0 flex items-center justify-end gap-3 mt-4 sm:mt-6 pt-3 sm:pt-4 pb-1 border-t border-slate-800 bg-slate-900">
                  <button
                    type="button"
                    onClick={() => setShowTesterModal(false)}
                    className="px-4 py-2 text-xs font-semibold text-slate-950 bg-amber-400 hover:bg-amber-300 rounded-xl transition-colors cursor-pointer"
                  >
                    Done
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

    </div>
  );
}