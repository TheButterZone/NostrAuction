/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useCallback } from 'react';
import {
  Clock, ExternalLink, RefreshCw, AlertCircle, ArrowLeft, Radio, CheckCircle2
} from 'lucide-react';
import { nip19 } from 'nostr-tools';

interface DiscoveredAuction {
  eventId: string;
  authorPubkey: string;
  noteContent: string;
  createdAt: number;
  relayUrl: string;
  neventParam: string;
  anchorParam: string;
  startingBidSats: number;
  targetBlock: number;
  launchUrl: string;
}

const DEFAULT_STARTING_BID = 250000;
const RELAY_TIMEOUT_MS = 4000;
const RECENT_WINDOW_SECONDS = 7 * 24 * 60 * 60;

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

function decodeEventHexId(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return '';
  try {
    if (trimmed.startsWith('nevent1')) {
      const decoded = nip19.decode(trimmed);
      if (decoded.type === 'nevent') return decoded.data.id.toLowerCase();
    } else if (trimmed.startsWith('note1')) {
      const decoded = nip19.decode(trimmed);
      if (decoded.type === 'note') return decoded.data.toLowerCase();
    } else if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
      return trimmed.toLowerCase();
    }
  } catch {
    return '';
  }
  return '';
}

function parseNonNegativeInt(raw: string | null, fallback: number): number {
  if (!raw || !raw.trim()) return fallback;
  const parsed = parseInt(raw.trim(), 10);
  if (isNaN(parsed) || parsed < 0) return fallback;
  return parsed;
}

function truncatePubkey(pubkey: string): string {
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
}

function extractAuctionFromEvent(ev: any, relayUrl: string): DiscoveredAuction | null {
  if (!ev || typeof ev.content !== 'string' || !ev.id || !ev.pubkey) return null;

  const urlMatch = ev.content.match(/https?:\/\/nostrauction\.shakespeare\.wtf\/[^\s<>"')]+/i);
  if (!urlMatch) return null;

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(urlMatch[0]);
  } catch {
    return null;
  }

  const neventRaw = parsedUrl.searchParams.get('nevent') || parsedUrl.searchParams.get('e') || '';
  const targetEventId = decodeEventHexId(neventRaw);
  if (!targetEventId) return null;

  const anchorRaw = parsedUrl.searchParams.get('anchor') || '';
  const startingBidSats = parseNonNegativeInt(
    parsedUrl.searchParams.get('start') ||
      parsedUrl.searchParams.get('starting_bid') ||
      parsedUrl.searchParams.get('bid'),
    DEFAULT_STARTING_BID
  );
  const targetBlock = parseNonNegativeInt(
    parsedUrl.searchParams.get('block') ||
      parsedUrl.searchParams.get('height') ||
      parsedUrl.searchParams.get('closing_block'),
    0
  );

  if (targetBlock <= 0) return null;

  const localParams = new URLSearchParams();
  localParams.set('nevent', neventRaw);
  if (anchorRaw) localParams.set('anchor', anchorRaw);
  localParams.set('start', String(startingBidSats));
  localParams.set('block', String(targetBlock));

  return {
    eventId: targetEventId,
    authorPubkey: ev.pubkey.toLowerCase(),
    noteContent: ev.content,
    createdAt: typeof ev.created_at === 'number' ? ev.created_at : 0,
    relayUrl,
    neventParam: neventRaw,
    anchorParam: anchorRaw,
    startingBidSats,
    targetBlock,
    launchUrl: `./?${localParams.toString()}`,
  };
}

export default function AuctionsDirectory() {
  const [currentBlockHeight, setCurrentBlockHeight] = useState<number | null>(null);
  const [blockError, setBlockError] = useState<string | null>(null);
  const [discoveredAuctions, setDiscoveredAuctions] = useState<DiscoveredAuction[]>([]);
  const [isScanning, setIsScanning] = useState<boolean>(true);
  const [relaysCompleted, setRelaysCompleted] = useState<number>(0);

  const scanAuctions = useCallback(async () => {
    setIsScanning(true);
    setBlockError(null);
    setRelaysCompleted(0);

    // 1. One-shot REST fetch for current chain tip height
    const blockPromise = fetch('https://mempool.space/api/blocks/tip/height', { cache: 'no-store' })
      .then(async (res) => {
        if (!res.ok) throw new Error('Failed to fetch block height');
        const height = parseInt((await res.text()).trim(), 10);
        if (!isNaN(height) && height > 0) {
          setCurrentBlockHeight(height);
          return height;
        }
        return null;
      })
      .catch((err) => {
        console.warn('Mempool tip height error:', err);
        setBlockError('Mempool API unreachable — showing all discovered auctions');
        return null;
      });

    // 2. One-shot relay scan: collect until EOSE or 4s timeout, then close immediately
    const byTargetEventId = new Map<string, DiscoveredAuction>();
    const sinceTimestamp = Math.floor(Date.now() / 1000) - RECENT_WINDOW_SECONDS;

    const relayPromises = DEFAULT_RELAYS.map((relayUrl) => {
      return new Promise<void>((resolve) => {
        let finished = false;
        let ws: WebSocket | null = null;
        const pendingSubs = new Set<string>(['tag_sub', 'search_sub', 'recent_sub']);

        const finish = () => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
            try {
              ws.close();
            } catch {
              // Safe close
            }
          }
          setRelaysCompleted((prev) => prev + 1);
          resolve();
        };

        const timer = setTimeout(finish, RELAY_TIMEOUT_MS);

        try {
          ws = new WebSocket(relayUrl);

          ws.onopen = () => {
            if (finished || !ws) return;
            ws.send(JSON.stringify(['REQ', 'tag_sub', { kinds: [1, 1111], '#t': ['nostrauction'], limit: 200 }]));
            ws.send(JSON.stringify(['REQ', 'search_sub', { kinds: [1, 1111], search: 'nostrauction.shakespeare.wtf', limit: 200 }]));
            ws.send(JSON.stringify(['REQ', 'recent_sub', { kinds: [1, 1111], since: sinceTimestamp, limit: 500 }]));
          };

          ws.onmessage = (event) => {
            if (finished) return;
            try {
              const msg = JSON.parse(event.data);
              if (!Array.isArray(msg)) return;

              if (msg[0] === 'EOSE' && typeof msg[1] === 'string') {
                pendingSubs.delete(msg[1]);
                if (pendingSubs.size === 0) {
                  finish();
                }
                return;
              }

              if (msg[0] === 'EVENT' && msg[2]) {
                const parsed = extractAuctionFromEvent(msg[2], relayUrl);
                if (parsed) {
                  const existing = byTargetEventId.get(parsed.eventId);
                  if (!existing || parsed.createdAt < existing.createdAt) {
                    byTargetEventId.set(parsed.eventId, parsed);
                  }
                }
              }
            } catch {
              // Ignore malformed relay frames
            }
          };

          ws.onerror = () => finish();
          ws.onclose = () => finish();
        } catch {
          finish();
        }
      });
    });

    await Promise.all([blockPromise, ...relayPromises]);

    const results = Array.from(byTargetEventId.values()).sort((a, b) => a.targetBlock - b.targetBlock);
    setDiscoveredAuctions(results);
    setIsScanning(false);
  }, []);

  useEffect(() => {
    scanAuctions();
  }, [scanAuctions]);

  const liveAuctions = currentBlockHeight !== null
    ? discoveredAuctions.filter((a) => a.targetBlock > currentBlockHeight)
    : discoveredAuctions;

  return (
    <div className="min-h-screen overflow-x-hidden bg-slate-950 text-slate-100 flex flex-col font-sans selection:bg-amber-500/30 selection:text-amber-200">
      <header className="flex flex-wrap items-center justify-between gap-4 px-4 sm:px-6 py-4 border-b border-slate-800/80 bg-slate-900/55 backdrop-blur-md sticky top-0 z-50">
        <div className="flex items-center gap-3">
          <a
            href="./#/"
            onClick={() => {
              if (window.location.hash) {
                window.location.hash = '';
              }
            }}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-200 bg-slate-800 hover:bg-slate-700 rounded-lg border border-slate-700 transition-colors"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            Auction Terminal
          </a>
          <span className="text-base sm:text-lg font-bold tracking-tight text-white">
            NostrAuction <span className="text-amber-400 font-mono text-xs ml-1 px-2 py-0.5 rounded bg-amber-500/10 border border-amber-500/20">LIVE DIRECTORY</span>
          </span>
        </div>

        <div className="flex items-center gap-3">
          <div className="text-xs font-mono text-slate-300 bg-slate-950/70 px-3 py-1.5 rounded-lg border border-slate-800 flex items-center gap-1.5">
            <Clock className="w-3.5 h-3.5 text-amber-400" />
            <span>Tip: {currentBlockHeight !== null ? currentBlockHeight.toLocaleString() : 'Syncing...'}</span>
          </div>
          <button
            type="button"
            onClick={scanAuctions}
            disabled={isScanning}
            className="flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-slate-950 bg-amber-400 hover:bg-amber-300 disabled:opacity-50 rounded-lg transition-colors cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isScanning ? 'animate-spin' : ''}`} />
            {isScanning ? `Scanning (${relaysCompleted}/${DEFAULT_RELAYS.length})...` : 'Rescan Relays'}
          </button>
        </div>
      </header>

      <main className="flex-1 max-w-5xl w-full mx-auto px-4 sm:px-6 py-8 flex flex-col gap-6">
        <div className="rounded-2xl bg-slate-900/80 border border-slate-800/80 p-6 shadow-xl">
          <h1 className="text-2xl font-bold text-white tracking-tight mb-2">
            Live Nostr Bitcoin Auctions
          </h1>
          <p className="text-sm text-slate-300 leading-relaxed">
            One-shot snapshot across {DEFAULT_RELAYS.length} Nostr relays for notes linking <code className="text-amber-300 font-mono text-xs">nostrauction.shakespeare.wtf</code> whose closing block height has not yet been reached.
          </p>
          <p className="text-xs text-slate-400 font-mono mt-2">
            Auctioneers: include your <code className="text-slate-200">nostrauction.shakespeare.wtf/?...</code> link and hashtag <code className="text-amber-300">#nostrauction</code> in your auction announcement note so all relays index it.
          </p>
        </div>

        {blockError && (
          <div className="rounded-xl bg-amber-950/50 border border-amber-500/40 p-4 flex items-center gap-3 text-xs font-mono text-amber-200">
            <AlertCircle className="w-4 h-4 text-amber-400 shrink-0" />
            <span>{blockError}</span>
          </div>
        )}

        {isScanning ? (
          <div className="text-center py-16 bg-slate-900/60 rounded-2xl border border-slate-800/80">
            <Radio className="w-8 h-8 text-amber-400 mx-auto mb-3 animate-pulse" />
            <p className="text-sm font-medium text-slate-200">
              Querying {DEFAULT_RELAYS.length} relays ({relaysCompleted}/{DEFAULT_RELAYS.length} responded)...
            </p>
            <p className="text-xs text-slate-400 font-mono mt-1">
              Sockets close immediately upon EOSE or {RELAY_TIMEOUT_MS / 1000}s timeout.
            </p>
          </div>
        ) : liveAuctions.length > 0 ? (
          <div className="space-y-4">
            {liveAuctions.map((auction) => {
              const blocksLeft = currentBlockHeight !== null ? auction.targetBlock - currentBlockHeight : null;
              return (
                <div
                  key={auction.eventId}
                  className="rounded-2xl bg-slate-900/80 border border-slate-800/80 hover:border-amber-500/40 p-6 shadow-xl transition-colors flex flex-col md:flex-row items-start md:items-center justify-between gap-6"
                >
                  <div className="space-y-2.5 flex-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2 text-xs font-mono">
                      <span className="px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-400 border border-emerald-500/30 flex items-center gap-1">
                        <CheckCircle2 className="w-3 h-3" /> LIVE
                      </span>
                      <span className="text-amber-300 font-semibold">
                        Host: {truncatePubkey(auction.authorPubkey)}
                      </span>
                      <span className="text-slate-600">·</span>
                      <span className="text-slate-400">
                        Via {auction.relayUrl.replace('wss://', '')}
                      </span>
                    </div>

                    <p className="text-sm text-slate-200 font-mono bg-slate-950/60 p-3.5 rounded-xl border border-slate-800/80 break-words whitespace-pre-wrap">
                      {auction.noteContent}
                    </p>

                    <div className="flex flex-wrap items-center gap-4 text-xs font-mono text-slate-300">
                      <span>
                        Starting Bid: <strong className="text-white">{auction.startingBidSats.toLocaleString()} sats</strong>
                      </span>
                      <span>·</span>
                      <span>
                        Closing Block: <strong className="text-amber-400">{auction.targetBlock.toLocaleString()}</strong>
                      </span>
                      {blocksLeft !== null && (
                        <>
                          <span>·</span>
                          <span>
                            Blocks Left: <strong className="text-emerald-400">{blocksLeft.toLocaleString()}</strong>
                          </span>
                        </>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap md:flex-col items-stretch gap-2 shrink-0 w-full md:w-auto">
                    <a
                      href={auction.launchUrl}
                      className="px-4 py-2.5 text-xs font-semibold text-slate-950 bg-amber-400 hover:bg-amber-300 rounded-xl transition-colors text-center shadow-lg shadow-amber-400/10"
                    >
                      Open Live Auction →
                    </a>
                    <a
                      href={`https://njump.me/${encodeURIComponent(auction.neventParam)}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="px-4 py-2 text-xs font-medium text-slate-300 bg-slate-800 hover:bg-slate-700 rounded-xl border border-slate-700 transition-colors flex items-center justify-center gap-1.5"
                    >
                      View Note <ExternalLink className="w-3 h-3" />
                    </a>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="text-center py-16 bg-slate-900/60 rounded-2xl border border-slate-800/80">
            <AlertCircle className="w-8 h-8 text-amber-400 mx-auto mb-3 opacity-80" />
            <p className="text-sm font-medium text-slate-200">
              No active auctions found across the {DEFAULT_RELAYS.length} relays.
            </p>
            <p className="text-xs text-slate-400 font-mono mt-1">
              Click Rescan Relays to check again or return to the terminal to open an auction by nevent.
            </p>
          </div>
        )}
      </main>

      <footer className="border-t border-slate-800/80 bg-slate-900/40 py-6 px-6 text-center text-xs text-slate-400 font-mono">
        <p>
          <a href="./" className="hover:text-amber-400 transition-colors">NostrAuction Terminal</a> ·{' '}
          <a href="https://github.com/TheButterZone/NostrAuction" target="_blank" rel="noopener noreferrer" className="hover:text-amber-400 transition-colors">GitHub</a>
        </p>
      </footer>
    </div>
  );
}