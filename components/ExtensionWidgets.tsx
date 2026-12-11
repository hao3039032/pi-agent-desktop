"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";
import { AnsiText } from "@/components/AnsiText";
import type { ExtensionWidgetItem } from "@/lib/types";
import { visibleExtensionWidgets } from "@/lib/extension-widgets";
import { SubagentFleetPanel } from "./SubagentFleetPanel";

// Public widget identities emitted by pi-subagents, not tool-name heuristics.
// The API independently verifies that the package is loaded in this session.
export function isSubagentFleetWidget(key: string): boolean {
  return key === "subagent-fleet-status" || key === "subagent-async";
}

/** A fleet widget in a project session shows its native controls in place of its lines. */
function hasNativeControls(widget: ExtensionWidgetItem, sessionId?: string): boolean {
  return Boolean(sessionId && isSubagentFleetWidget(widget.key));
}

/**
 * The widgets that get a trigger: those with visible lines (lib/extension-widgets.ts), and in a
 * project session the fleet widgets, whose native controls stand in for what they render.
 */
function shownExtensionWidgets(widgets: ExtensionWidgetItem[], sessionId?: string): ExtensionWidgetItem[] {
  const visible = new Set(visibleExtensionWidgets(widgets).map((widget) => widget.key));
  return widgets.filter((widget) => visible.has(widget.key) || hasNativeControls(widget, sessionId));
}

export const DEFAULT_EXPANDED_WIDGET_LINES = 3;
export const WIDGET_UPDATE_IDLE_MS = 1100;

export function formatExtensionWidgetContent(lines: string[]): string {
  return lines.join("\n");
}

export function snapshotExtensionWidgetContents(
  widgets: ExtensionWidgetItem[],
): Map<string, string[]> {
  return new Map(widgets.map((widget) => [widget.key, [...widget.lines]]));
}

export function getUpdatedExtensionWidgetKeys(
  previous: ReadonlyMap<string, readonly string[]> | null,
  next: ReadonlyMap<string, readonly string[]>,
): string[] {
  if (!previous) return [];
  return Array.from(next, ([key, lines]) => {
    const previousLines = previous.get(key);
    if (!previousLines || previousLines.length !== lines.length) {
      return previousLines ? key : null;
    }
    return lines.some((line, index) => line !== previousLines[index]) ? key : null;
  }).filter((key): key is string => key !== null);
}

function getDefaultExpandedWidgetKey(widgets: ExtensionWidgetItem[], sessionId?: string): string | null {
  return shownExtensionWidgets(widgets, sessionId).find((widget) => {
    if (hasNativeControls(widget, sessionId)) return false;
    const lineCount = widget.lines.length;
    return lineCount > 1 && lineCount <= DEFAULT_EXPANDED_WIDGET_LINES;
  })?.key ?? null;
}

export function getNextExpandedWidgetKey(
  currentKey: string | null,
  requestedKey: string,
): string | null {
  return currentKey === requestedKey ? null : requestedKey;
}

/**
 * `children` (the status line) joins the triggers in one row, so the whole row
 * scrolls sideways together; the expanded panel stays above it, out of the scroll.
 */
export function ExtensionWidgets(
  { widgets, sessionId, children }: { widgets: ExtensionWidgetItem[]; sessionId?: string; children?: ReactNode },
) {
  const { t } = useI18n();
  const idPrefix = useId();
  const previousContentsRef = useRef<Map<string, string[]> | null>(null);
  const updateClearTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const [expandedWidgetKey, setExpandedWidgetKey] = useState<string | null>(
    () => getDefaultExpandedWidgetKey(widgets, sessionId),
  );
  const [updatingWidgetKeys, setUpdatingWidgetKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  useEffect(() => {
    const nextContents = snapshotExtensionWidgetContents(widgets);
    const updatedKeys = getUpdatedExtensionWidgetKeys(
      previousContentsRef.current,
      nextContents,
    );
    previousContentsRef.current = nextContents;

    for (const [key, timer] of updateClearTimersRef.current) {
      if (nextContents.has(key)) continue;
      clearTimeout(timer);
      updateClearTimersRef.current.delete(key);
    }

    setUpdatingWidgetKeys((current) => {
      const next = new Set(Array.from(current).filter((key) => nextContents.has(key)));
      for (const key of updatedKeys) next.add(key);
      if (
        next.size === current.size
        && Array.from(next).every((key) => current.has(key))
      ) return current;
      return next;
    });

    for (const key of updatedKeys) {
      const currentTimer = updateClearTimersRef.current.get(key);
      if (currentTimer) clearTimeout(currentTimer);
      updateClearTimersRef.current.set(key, setTimeout(() => {
        updateClearTimersRef.current.delete(key);
        setUpdatingWidgetKeys((current) => {
          if (!current.has(key)) return current;
          const next = new Set(current);
          next.delete(key);
          return next;
        });
      }, WIDGET_UPDATE_IDLE_MS));
    }
  }, [widgets]);

  useEffect(() => () => {
    for (const timer of updateClearTimersRef.current.values()) clearTimeout(timer);
    updateClearTimersRef.current.clear();
  }, []);

  const shownWidgets = shownExtensionWidgets(widgets, sessionId);
  if (shownWidgets.length === 0) return null;

  const expandedWidget = shownWidgets.find((widget) => widget.key === expandedWidgetKey);

  const toggleWidget = (widget: ExtensionWidgetItem) => {
    setExpandedWidgetKey((current) => getNextExpandedWidgetKey(current, widget.key));
  };

  return (
    // `display: contents` keeps the panels and the trigger row direct flex
    // children of the composer shelf while one keydown handler covers both:
    // Escape from the still-focused trigger must collapse the panel instead of
    // reaching the global shortcut that stops the running agent.
    <div
      style={{ display: "contents" }}
      onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
        if (!expandedWidget || event.key !== "Escape" || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        setExpandedWidgetKey(null);
        document.getElementById(`${idPrefix}-trigger-${shownWidgets.indexOf(expandedWidget)}`)?.focus();
      }}
    >
      {expandedWidget && (
        <div className={`extension-widget-panels${sessionId && isSubagentFleetWidget(expandedWidget.key) ? " is-subagent-fleet" : ""}`}>
          {(() => {
            const widget = expandedWidget;
            const index = shownWidgets.indexOf(widget);
            const triggerId = `${idPrefix}-trigger-${index}`;
            const panelId = `${idPrefix}-panel-${index}`;
            return (
              <section
                key={widget.key}
                id={panelId}
                className="extension-widget-panel"
                aria-labelledby={triggerId}
              >
                <div className="extension-widget-panel-heading">{widget.key}</div>
                {sessionId && isSubagentFleetWidget(widget.key) ? (
                  <SubagentFleetPanel key={sessionId} sessionId={sessionId} />
                ) : (
                  <pre className="extension-widget-content">
                    <AnsiText text={formatExtensionWidgetContent(widget.lines)} />
                  </pre>
                )}
              </section>
            );
          })()}
        </div>
      )}
      <div className="extension-status-row">
        <div className="extension-widget-triggers" aria-label={t("chat.extensionWidgets")}>
          {shownWidgets.map((widget, index) => {
            const expanded = widget.key === expandedWidget?.key;
            const updating = updatingWidgetKeys.has(widget.key);
            const lineCountLabel = t(
              widget.lines.length === 1 ? "chat.extensionWidgetLine" : "chat.extensionWidgetLines",
              { count: widget.lines.length },
            );
            const placementLabel = t(
              widget.placement === "belowEditor"
                ? "chat.extensionWidgetBelow"
                : "chat.extensionWidgetAbove",
            );
            const triggerId = `${idPrefix}-trigger-${index}`;
            const panelId = `${idPrefix}-panel-${index}`;
            const content = (
              <>
                <span className="extension-widget-update-pulse" aria-hidden="true" />
                <span className="extension-widget-placement" aria-hidden="true">
                  <svg
                    className="extension-widget-placement-icon"
                    viewBox="0 0 8 6"
                    width="8"
                    height="6"
                    data-direction={widget.placement === "belowEditor" ? "down" : "up"}
                    focusable="false"
                  >
                    <path
                      d={widget.placement === "belowEditor"
                        ? "M0 0h8L4 6z"
                        : "M4 0l4 6H0z"}
                    />
                  </svg>
                </span>
                <span className="extension-widget-key">{widget.key}</span>
              </>
            );

            return (
              <button
                key={widget.key}
                id={triggerId}
                type="button"
                className={`extension-widget-trigger${expanded ? " is-expanded" : ""}${updating ? " is-updating" : ""}`}
                aria-controls={panelId}
                aria-expanded={expanded}
                aria-label={`${placementLabel}: ${widget.key}, ${lineCountLabel}`}
                title={`${widget.key} - ${placementLabel} - ${expanded ? t("i18n.collapse") : t("i18n.expand")}`}
                onClick={() => toggleWidget(widget)}
              >
                {content}
              </button>
            );
          })}
        </div>
        {children}
      </div>
    </div>
  );
}
