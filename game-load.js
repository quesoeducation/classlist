const GAME_LOAD_CHANNEL = 'quasar-game-load';
const GAME_LOAD_PERIOD_MS = 250;
const GAME_LOAD_FORGET_MS = 10000;
const gameLoads = new Map();
let gameLoadChannel = null;

function gameIdOfUrl(href) {
  try {
    const url = new URL(href);
    if (url.origin !== location.origin) return null;
    const match = /^\/api\/g\/([^/]+)\//.exec(url.pathname);
    return match ? decodeURIComponent(match[1]) : null;
  } catch {
    return null;
  }
}

async function gameIdOfClient(event) {
  try {
    const client = event.clientId ? await self.clients.get(event.clientId) : null;
    return client ? gameIdOfUrl(client.url) : null;
  } catch {
    return null;
  }
}

function gameLoadState(id) {
  let state = gameLoads.get(id);
  if (!state) {
    state = { id, bytes: 0, inflight: 0, lengths: 0, unknown: 0, last: 0, timer: 0, forget: 0 };
    gameLoads.set(id, state);
  }
  return state;
}

function gameLoadPost(state) {
  state.timer = 0;
  state.last = Date.now();
  try {
    gameLoadChannel ||= new BroadcastChannel(GAME_LOAD_CHANNEL);
    const total = state.unknown === 0 && state.lengths > 0 ? state.lengths : undefined;
    gameLoadChannel.postMessage({ id: state.id, bytes: state.bytes, inflight: state.inflight, total });
  } catch {}
  clearTimeout(state.forget);
  if (state.inflight === 0) state.forget = setTimeout(() => gameLoads.delete(state.id), GAME_LOAD_FORGET_MS);
}

function gameLoadTick(state) {
  if (state.timer) return;
  state.timer = setTimeout(() => gameLoadPost(state), Math.max(0, GAME_LOAD_PERIOD_MS - (Date.now() - state.last)));
}

function countGameResponse(id, response) {
  try {
    if (!id || !response.body || (response.status !== 200 && response.status !== 206)) return response;
    const state = gameLoadState(id);
    const length = response.headers.has('Content-Encoding') ? 0 : Number(response.headers.get('Content-Length')) || 0;
    let reader = null;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      state.inflight--;
      if (!length) state.unknown--;
      gameLoadTick(state);
    };
    const body = new ReadableStream({
      async pull(controller) {
        try {
          const chunk = await reader.read();
          if (chunk.done) {
            finish();
            controller.close();
            return;
          }
          state.bytes += chunk.value.byteLength;
          gameLoadTick(state);
          controller.enqueue(chunk.value);
        } catch (error) {
          finish();
          controller.error(error);
        }
      },
      cancel(reason) {
        finish();
        return reader.cancel(reason);
      },
    });
    const counted = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    reader = response.body.getReader();
    state.inflight++;
    state.lengths += length;
    if (!length) state.unknown++;
    gameLoadTick(state);
    return counted;
  } catch {
    return response;
  }
}

async function countedGameResponse(event, work) {
  const response = await work();
  try {
    const id = gameIdOfUrl(event.request.url) || (await gameIdOfClient(event));
    return countGameResponse(id, response);
  } catch {
    return response;
  }
}
