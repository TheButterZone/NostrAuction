import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import AuctionsDirectory from './AuctionsDirectory.tsx';
import './index.css';

const isDirectoryView =
  window.location.hash.startsWith('#/auctions') ||
  new URLSearchParams(window.location.search).get('view') === 'auctions';

createRoot(document.getElementById('root')!).render(
  isDirectoryView ? <AuctionsDirectory /> : <App />,
);