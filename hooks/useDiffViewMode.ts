"use client";

import { useCallback, useSyncExternalStore } from "react";
import { APP_PREF_KEYS, getPref, setPref } from "@/lib/app-prefs";

export type DiffViewMode = "split" | "unified";

const DEFAULT: DiffViewMode = "split";
const listeners = new Set<() => void>();

function readStored(): DiffViewMode {
  const v = getPref(APP_PREF_KEYS.diffViewMode);
  return v === "unified" || v === "split" ? v : DEFAULT;
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

function getServerSnapshot(): DiffViewMode {
  return DEFAULT;
}

export function useDiffViewMode(): {
  mode: DiffViewMode;
  setMode: (next: DiffViewMode) => void;
} {
  const mode = useSyncExternalStore(subscribe, readStored, getServerSnapshot);

  const setMode = useCallback((next: DiffViewMode) => {
    setPref(APP_PREF_KEYS.diffViewMode, next);
    listeners.forEach((cb) => cb());
  }, []);

  return { mode, setMode };
}

/**
 * The side panel's file-change layout: unified by default (the panel is
 * narrow), split when the reader picks it on a wide layout.
 */
export type PanelDiffStyle = "unified" | "split";
const panelListeners = new Set<() => void>();
const PANEL_DEFAULT: PanelDiffStyle = "unified";

function readPanelStyle(): PanelDiffStyle {
  const v = getPref(APP_PREF_KEYS.fileChangeDiffStyle);
  return v === "split" || v === "unified" ? v : PANEL_DEFAULT;
}

function subscribePanel(cb: () => void): () => void {
  panelListeners.add(cb);
  return () => {
    panelListeners.delete(cb);
  };
}

export function usePanelDiffStyle(): { style: PanelDiffStyle; setStyle: (next: PanelDiffStyle) => void } {
  const style = useSyncExternalStore(subscribePanel, readPanelStyle, () => PANEL_DEFAULT);
  const setStyle = useCallback((next: PanelDiffStyle) => {
    setPref(APP_PREF_KEYS.fileChangeDiffStyle, next);
    panelListeners.forEach((cb) => cb());
  }, []);
  return { style, setStyle };
}
