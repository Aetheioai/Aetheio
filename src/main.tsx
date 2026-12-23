import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import { installErrorReporter } from './utils/errorReporter';
import { ensureLocalFolders } from './services/native/localFolders';
import { initAppearance } from './lib/appearance';

// Install reporter first so boot-time crashes are captured.
installErrorReporter();
void ensureLocalFolders();
initAppearance();


createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
