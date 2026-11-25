import React from 'react';
import ReactDOM from 'react-dom/client';
import { HashRouter, Routes, Route } from 'react-router-dom';
import DesktopLogin from './pages/desktop/Login';
import DesktopPOS from './pages/desktop/POS';
import ErrorBoundary from './components/ErrorBoundary';
import { initTheme } from './lib/theme';
import { installQaBridge } from './lib/qa_bridge';
import './css/app.css';

// Initialize light/dark theme class on document element
initTheme();

installQaBridge();

ReactDOM.createRoot(document.getElementById('desktop-root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <HashRouter>
        <Routes>
          <Route path="/" element={<DesktopLogin />} />
          <Route path="/pos" element={<DesktopPOS />} />
        </Routes>
      </HashRouter>
    </ErrorBoundary>
  </React.StrictMode>
);
