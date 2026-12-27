import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { applyTheme, storedTheme } from './lib/theme';
import { captureUrlToken } from './lib/url-token';
import './styles.css';

// First, before anything renders: move a board link's token into this tab's storage and out of the address bar.
captureUrlToken();
applyTheme(storedTheme()); // index.html already did; this covers a page opened without that script

const rootElement = document.getElementById('root');
if (!rootElement) throw new Error('Missing #root element in index.html');

// The app shell works offline (section 5). Service workers need a secure context: localhost, HTTPS and the tunnel
// have one; a plain http://192.168... address does not, and there the board simply works online only. Not in
// development, where Vite serves files that change all the time.
if (import.meta.env.PROD && 'serviceWorker' in navigator && window.isSecureContext) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch((error: unknown) => console.warn('offline support is off', error));
  });
}

createRoot(rootElement).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
