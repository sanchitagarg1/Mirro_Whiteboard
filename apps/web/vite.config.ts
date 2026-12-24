import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// The dev proxy to the server on port 4000 is added together with the server (P0, step 3+).
export default defineConfig({
  plugins: [react()],
});
