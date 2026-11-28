import { createRoot } from 'react-dom/client';
import { App } from './App';
import { watchAppUpdates } from './lib/appUpdate';
import './styles/tokens.css';
import './styles/app.css';

document.body.addEventListener('touchstart', () => {}, { passive: true });
createRoot(document.getElementById('root')!).render(<App />);
watchAppUpdates();

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  void navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).catch(() => {});
}
