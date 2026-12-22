import '@fontsource-variable/plus-jakarta-sans';
import '@fontsource-variable/newsreader';
import 'katex/dist/katex.min.css';
import './styles/tokens.css';
import './styles/workbench.css';
import './styles/operate.css';

import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error('Missing #root mount container in index.html');
}

createRoot(rootElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
