import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import AuctionsDirectory from './AuctionsDirectory.tsx';
import { shouldRenderTerminal } from './auctionView';
import './index.css';

function SiteFooter() {
  return (
    <footer className="border-t border-slate-800/80 bg-slate-900/40 py-6 px-6 text-center text-xs text-slate-400 font-mono">
      <p><a href="https://github.com/TheButterZone/NostrAuction" target="_blank">NostrAuction Nostr Auction Terminal</a> · Powered by Decentralized Relays & Bitcoin Block Height Verification · <a href="bitcoin:bc1qn5kua7a4r7xasgnd6mt4k5huv45gcm3rs545u2">LLM war-coded by TheButterZone</a></p>
    </footer>
  );
}

function Root() {
  const [showTerminal, setShowTerminal] = useState<boolean>(() => shouldRenderTerminal());

  useEffect(() => {
    const syncRoute = () => setShowTerminal(shouldRenderTerminal());
    window.addEventListener('popstate', syncRoute);
    window.addEventListener('hashchange', syncRoute);
    return () => {
      window.removeEventListener('popstate', syncRoute);
      window.removeEventListener('hashchange', syncRoute);
    };
  }, []);

  return (
    <>
      {showTerminal ? <App /> : <AuctionsDirectory />}
      <SiteFooter />
    </>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Root />
  </StrictMode>
);