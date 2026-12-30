import { mountApp } from './app.js';

const root = document.getElementById('app');
if (root) {
  mountApp(root, { productExperience: new URLSearchParams(window.location.search).get('view') !== 'management' });
}
