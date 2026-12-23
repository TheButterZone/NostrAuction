export const AUCTION_QUERY_KEYS = [
  'nevent',
  'e',
  'anchor',
  'start',
  'starting_bid',
  'bid',
  'block',
  'height',
  'closing_block',
] as const;

export interface TerminalParams {
  nevent?: string;
  anchor?: string;
  start?: string | number;
  block?: string | number;
  configure?: boolean;
}

export function shouldRenderTerminal(locationLike: Location = window.location): boolean {
  const params = new URLSearchParams(locationLike.search);
  if (params.get('view') === 'auctions') {
    return false;
  }

  const hash = locationLike.hash.replace(/^#\/?/, '').toLowerCase();
  if (hash === 'auctions' || hash.startsWith('auctions/')) {
    return false;
  }

  if (AUCTION_QUERY_KEYS.some((key) => params.has(key))) {
    return true;
  }

  return hash === 'terminal' || hash === 'auction';
}

export function toggleAuctionView(
  target: 'terminal' | 'directory',
  terminalParams?: TerminalParams
): void {
  const url = new URL(window.location.href);

  if (target === 'directory') {
    for (const key of [...AUCTION_QUERY_KEYS, 'view', 'configure']) {
      url.searchParams.delete(key);
    }
    url.hash = '';
  } else {
    url.searchParams.delete('view');
    if (terminalParams?.nevent) {
      url.searchParams.set('nevent', terminalParams.nevent);
    }
    if (terminalParams?.anchor?.trim()) {
      url.searchParams.set('anchor', terminalParams.anchor.trim());
    }
    if (terminalParams?.start !== undefined) {
      url.searchParams.set('start', String(terminalParams.start));
    }
    if (terminalParams?.block !== undefined) {
      url.searchParams.set('block', String(terminalParams.block));
    }
    if (terminalParams?.configure) {
      url.searchParams.set('configure', '1');
    } else {
      url.searchParams.delete('configure');
    }
    url.hash = '';
  }

  window.history.pushState({}, '', url.toString());
  window.dispatchEvent(new PopStateEvent('popstate'));
}