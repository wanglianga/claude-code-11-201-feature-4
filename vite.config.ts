import {defineConfig} from 'vite';
import {resolve} from 'node:path';
export default defineConfig({build:{rollupOptions:{input:{index:resolve(__dirname,'index.html'),stand:resolve(__dirname,'stand.html'),transport:resolve(__dirname,'transport.html')}}}});
