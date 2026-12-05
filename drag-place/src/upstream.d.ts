/// <reference types="vite/client" />

declare module 'virtual:upstream-data' {
  const data: import('./upstreamParse').UpstreamData;
  export default data;
}
