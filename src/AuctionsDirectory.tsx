/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useCallback } from 'react';
import {
  Clock, ExternalLink, RefreshCw, AlertCircle, Radio, CheckCircle2, Settings2
} from 'lucide-react';
import { nip19 } from 'nostr-tools';
import { toggleAuctionView } from './auctionView';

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
  isExplicitLink: boolean;
}

const DEFAULT_TEST_NEVENT = "nevent1qgspnzhy9x60m7m66rg9c6rhcwev0k66ahllj72xst799l2sar8wy7sqyz00g9htar9cly8nu9pag5ydrnjtvf0lra7qar4ts4jauyyuh0cavmdttpz";
const DEFAULT_STARTING_BID = 250000;
const DEFAULT_TARGET_BLOCK = 977136;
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

function stripNostrScheme(input: string): string {
  return input.trim().replace(/^nostr:/i, '');
}

function decodeEventHexId(input: string): string {
  const trimmed = stripNostrScheme(input);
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

function parseBidSats(raw: string | null, fallback: number): number {
  if (!raw || !raw.trim()) return fallback;
  const cleaned = raw.trim().toLowerCase().replace(/\s+/g, '');
  const suffixMatch = cleaned.match(/^(\d+(?:[.,]\d+)?)([km])$/);
  if (suffixMatch) {
    const num = parseFloat(suffixMatch[1].replace(',', '.'));
    if (isNaN(num) || num < 0) return fallback;
    return Math.round(num * (suffixMatch[2] === 'm' ? 1_000_000 : 1_000));
  }
  return parseNonNegativeInt(cleaned.replace(/,/g, ''), fallback);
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

function hasAuctionHashtag(ev: any): boolean {
  if (Array.isArray(ev?.tags)) {
    const tagged = ev.tags.some(
      (tag: unknown) =>
        Array.isArray(tag) &&
        tag[0] === 't' &&
        typeof tag[1] === 'string' &&
        tag[1].toLowerCase() === 'nostrauction'
    );
    if (tagged) return true;
  }
  return typeof ev?.content === 'string' && /(?:^|\s)#nostrauction\b/i.test(ev.content);
}

function parseInlineAuctionTerms(content: string): { startingBidSats: number; targetBlock: number } | null {
  const blockMatch =
    content.match(/\b(?:closing\s*block|end(?:ing)?\s*block|target\s*block|block(?:\s*height)?)\s*[:=#-]?\s*(\d{5,8})\b/i) ||
    content.match(/@\s*block\s*[:=#-]?\s*(\d{5,8})\b/i);

  if (!blockMatch) return null;

  const targetBlock = parseNonNegativeInt(blockMatch[1], 0);
  if (targetBlock <= 0) return null;

  const bidMatch = content.match(
    /\b(?:start(?:ing)?\s*bid|min(?:imum)?\.?\s*bid|start|reserve)\s*[:=#-]?\s*([\d.,]+\s*[km]?)(?:\s*sats?)?\b/i
  );
  const startingBidSats = bidMatch
    ? parseBidSats(bidMatch[1], DEFAULT_STARTING_BID)
    : DEFAULT_STARTING_BID;

  return { startingBidSats, targetBlock };
}

function extractExplicitAuctionLink(ev: any, relayUrl: string): DiscoveredAuction | null {
  const authorPubkey = ev.pubkey.toLowerCase();
  const createdAt = typeof ev.created_at === 'number' ? ev.created_at : 0;

  const urlMatch = ev.content.match(/https?:\/\/nostrauction\.shakespeare\.wtf\/[^\s<>"')]+/i);
  if (!urlMatch) return null;

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(urlMatch[0]);
  } catch {
    return null;
  }

  const neventRaw = stripNostrScheme(
    parsedUrl.searchParams.get('nevent') || parsedUrl.searchParams.get('e') || ''
  );
  const targetEventId = decodeEventHexId(neventRaw);
  if (!targetEventId) return null;

  const anchorRaw = parsedUrl.searchParams.get('anchor') || '';
  const startingBidSats = parseBidSats(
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
    authorPubkey,
    noteContent: ev.content,
    createdAt,
    relayUrl,
    neventParam: neventRaw,
    anchorParam: anchorRaw,
    startingBidSats,
    targetBlock,
    launchUrl: `https://nostrauction.shakespeare.wtf/?${localParams.toString()}`,
    isExplicitLink: true,
  };
}

function extractInlineAuction(ev: any, relayUrl: string): DiscoveredAuction | null {
  if (!hasAuctionHashtag(ev) || !/^[0-9a-fA-F]{64}$/.test(ev.id)) {
    return null;
  }

  const inlineTerms = parseInlineAuctionTerms(ev.content);
  if (!inlineTerms) return null;

  const authorPubkey = ev.pubkey.toLowerCase();
  const createdAt = typeof ev.created_at === 'number' ? ev.created_at : 0;
  const eventHexId = ev.id.toLowerCase();

  let neventEncoded = '';
  try {
    neventEncoded = nip19.neventEncode({
      id: eventHexId,
      author: authorPubkey,
      relays: [relayUrl],
    });
  } catch {
    return null;
  }

  const localParams = new URLSearchParams();
  localParams.set('nevent', neventEncoded);
  localParams.set('start', String(inlineTerms.startingBidSats));
  localParams.set('block', String(inlineTerms.targetBlock));

  return {
    eventId: eventHexId,
    authorPubkey,
    noteContent: ev.content,
    createdAt,
    relayUrl,
    neventParam: neventEncoded,
    anchorParam: '',
    startingBidSats: inlineTerms.startingBidSats,
    targetBlock: inlineTerms.targetBlock,
    launchUrl: `https://nostrauction.shakespeare.wtf/?${localParams.toString()}`,
    isExplicitLink: false,
  };
}

function extractAuctionFromEvent(ev: any, relayUrl: string): DiscoveredAuction | null {
  if (!ev || typeof ev.content !== 'string' || !ev.id || !ev.pubkey) return null;

  // Prefer original auction post with #nostrauction + inline terms over a URL-only child event
  return extractInlineAuction(ev, relayUrl) || extractExplicitAuctionLink(ev, relayUrl);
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
            ws.send(JSON.stringify(['REQ', 'tag_sub', { kinds: [1, 1111, 30023], '#t': ['nostrauction'], limit: 200 }]));
            ws.send(JSON.stringify(['REQ', 'search_sub', { kinds: [1, 1111, 30023], search: 'nostrauction.shakespeare.wtf', limit: 200 }]));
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
                  if (!existing) {
                    byTargetEventId.set(parsed.eventId, parsed);
                  } else if (existing.isExplicitLink && !parsed.isExplicitLink) {
                    // Original parent note with #nostrauction & terms always beats a URL-only child event
                    byTargetEventId.set(parsed.eventId, {
                      ...parsed,
                      anchorParam: parsed.anchorParam || existing.anchorParam,
                    });
                  } else if (!existing.isExplicitLink && parsed.isExplicitLink) {
                    // Keep parent note; carry forward anchor if present on child link
                    if (!existing.anchorParam && parsed.anchorParam) {
                      byTargetEventId.set(parsed.eventId, {
                        ...existing,
                        anchorParam: parsed.anchorParam,
                      });
                    }
                  } else if (parsed.createdAt < existing.createdAt) {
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

    // Expose scan summary for DevTools inspection (console.table(window.__auctionDebug))
    (window as any).__auctionDebug = Array.from(byTargetEventId.values()).map((a) => ({
      id: a.eventId.slice(0, 8),
      explicit: a.isExplicitLink,
      createdAt: a.createdAt,
      relay: a.relayUrl,
    }));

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
        <button
          type="button"
          onClick={() =>
            toggleAuctionView('terminal', {
              nevent: DEFAULT_TEST_NEVENT,
              start: DEFAULT_STARTING_BID,
              block: DEFAULT_TARGET_BLOCK,
            })
          }
          title="Switch to Auction Terminal"
          className="flex items-center gap-3 text-left cursor-pointer group"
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
            NostrAuction <span className="text-amber-400 font-mono text-xs ml-1 px-2 py-0.5 rounded bg-amber-500/10 border border-amber-500/20">LIVE DIRECTORY</span>
          </span>
        </button>

        <div className="flex flex-wrap items-center gap-3">
          <div className="text-xs font-mono text-slate-300 bg-slate-950/70 px-3 py-1.5 rounded-lg border border-slate-800 flex items-center gap-1.5">
            <Clock className="w-3.5 h-3.5 text-amber-400" />
            <span>Tip: {currentBlockHeight !== null ? currentBlockHeight.toLocaleString() : 'Syncing...'}</span>
          </div>
          <button
            type="button"
            onClick={() =>
              toggleAuctionView('terminal', {
                nevent: DEFAULT_TEST_NEVENT,
                start: DEFAULT_STARTING_BID,
                block: DEFAULT_TARGET_BLOCK,
                configure: true,
              })
            }
            className="flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-amber-300 bg-slate-900 hover:bg-slate-800 border border-amber-500/40 rounded-lg transition-colors cursor-pointer"
          >
            <Settings2 className="w-3.5 h-3.5" />
            Configure Auction
          </button>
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
            One-shot snapshot across {DEFAULT_RELAYS.length} Nostr relays for active auctions whose closing block height has not yet been reached.
          </p>
          <p className="text-xs text-slate-400 font-mono mt-2">
            Auctioneers: For full customization, select <code className="text-amber-300">Configure Auction</code> above, or simply include <code className="text-amber-300">#nostrauction</code> and a closing block (e.g. <code className="text-slate-200">block: 930000</code>, optional <code className="text-slate-200">start: 250000</code> or <code className="text-slate-200">1.65m</code>) in a single note, or reply / update a <code className="text-slate-200">kind:30023</code> article with your <code className="text-slate-200">nostrauction.shakespeare.wtf/?...</code> link.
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
    </div>
  );
}