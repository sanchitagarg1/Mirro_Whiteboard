import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { captureUrlToken } from './lib/url-token';
import './styles.css';

// First, before anything renders: move a board link's token into this tab's storage and out of the address bar.
captureUrlToken();

const rootElement = document.getElementById('root');
if (!rootElement) throw new Error('Missing #root element in index.html');

createRoot(rootElement).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
