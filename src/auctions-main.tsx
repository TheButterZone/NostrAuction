import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import AuctionsDirectory from './AuctionsDirectory.tsx';
import './index.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AuctionsDirectory />
  </StrictMode>,
);
