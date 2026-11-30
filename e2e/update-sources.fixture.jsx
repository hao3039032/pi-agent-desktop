import React, { useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nProvider } from '../hooks/useI18n';
import { useTheme } from '../hooks/useTheme';
import { AppUpdatesSection } from '../components/AppUpdatesSection';
import { notifyServiceConfigSaved } from '../lib/distro/service-config-events';

// The real "Version & Updates" card against a stubbed native shell. Nothing
// here can install anything: the stub answers the check and records the calls.
const mode = new URLSearchParams(location.search).get('mode');
const fallbackMode = mode === 'browser' || mode === 'no-key';
const state = {
  sources: [
    { id: 'auto', kind: 'auto', available: true },
    { id: 'direct', kind: 'direct', available: true },
    { id: 'mirror:gh-proxy.com', kind: 'mirror', host: 'gh-proxy.com', available: true },
    { id: 'lw', kind: 'lw', available: true },
  ],
  // Per route: what the shell's check answers, and how long it takes.
  checks: {
    auto: { status: 'upToDate', currentVersion: '0.8.707', delay: 0 },
    direct: { status: 'upToDate', currentVersion: '0.8.707', delay: 0 },
    'mirror:gh-proxy.com': { status: 'upToDate', currentVersion: '0.8.707', delay: 0 },
    lw: { status: 'upToDate', currentVersion: '0.8.707', delay: 0 },
  },
  // What the server says about the LW route (`GET /api/desktop/update-availability`).
  availability: { available: true },
  calls: [],
  fetches: [],
};

window.__updateSourcesFixture = state;
window.__notifyServiceSaved = () => notifyServiceConfigSaved();
if (mode === 'no-key') state.sources = [];

const realFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input.url;
  state.fetches.push(url);
  if (url.startsWith('/api/desktop/update-availability')) {
    return new Response(JSON.stringify(state.availability), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }
  // The card must not read the server's release metadata in the packaged app:
  // answering a stale-looking payload is what would expose a regression.
  if (url.startsWith('/api/updates')) {
    if (fallbackMode) {
      // Hold the real component in its loading state until the test supplies
      // either a successful release, an upstream-check error, or HTTP failure.
      return new Promise((resolve) => {
        window.__settleFallback = (status, body) => resolve(new Response(JSON.stringify(body), {
          status, headers: { 'content-type': 'application/json' },
        }));
      });
    }
    return new Response(JSON.stringify({
      components: [{
        project: 'pi-agent-desktop',
        currentVersion: '0.1.0',
        latestVersion: '0.2.0',
        updateAvailable: true,
        releaseStatus: 'published',
        releaseUrl: 'https://github.com/hao3039032/pi-agent-desktop/releases/tag/v0.2.0',
      }],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  return realFetch(input, init);
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (mode !== 'browser') window.__TAURI_INTERNALS__ = {
  invoke: async (command, args) => {
    state.calls.push({ command, args });
    if (command === 'get_desktop_api_token') return 't'.repeat(48);
    // The real theme hook mirrors the resolved palette into the shell's config.
    if (command === 'set_ui_theme') return null;
    if (command === 'list_update_sources') return state.sources;
    if (command === 'check_available_update') {
      const answer = state.checks[args?.source] ?? { status: 'upToDate', currentVersion: '0.8.707' };
      if (answer.delay) await sleep(answer.delay);
      if (answer.failure) throw answer.failure;
      return {
        status: answer.status,
        currentVersion: answer.currentVersion,
        ...(answer.latestVersion ? { latestVersion: answer.latestVersion } : {}),
        ...(args?.source === 'lw' ? { sourceHost: 'ai-new-api.91prize.com' } : {}),
      };
    }
    // Installing is never exercised here: it would replace the app on disk.
    throw new Error(`fixture shell refuses ${command}`);
  },
};

function Harness() {
  // The app's real theme mechanism: it reads the stored preference, applies
  // `data-theme`/`.dark` to <html> and mirrors the result to the shell. The e2e
  // asserts the computed palette, so a fixture that only sets localStorage would
  // prove nothing.
  useTheme();
  useEffect(() => {
    document.documentElement.dataset.fixtureReady = '1';
  }, []);
  return (
    <I18nProvider>
      <div style={{ padding: 20, maxWidth: 620, margin: 'auto' }}>
        <AppUpdatesSection />
      </div>
    </I18nProvider>
  );
}

createRoot(document.getElementById('root')).render(<Harness />);
