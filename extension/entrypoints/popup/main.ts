import { mountPopup } from './App';
import './styles.css';

const root = document.getElementById('root');
if (!root) throw new Error('Popup root is missing.');

const unmount = mountPopup(root);
window.addEventListener('pagehide', unmount, { once: true });
