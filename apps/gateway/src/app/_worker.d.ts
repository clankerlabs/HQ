// The web app's own worker (apps/client/pages/_worker.ts), which the server puts beside entry.ts as it starts.
declare const worker: {
  fetch(request: Request, env: object): Response | Promise<Response>;
};
export default worker;
