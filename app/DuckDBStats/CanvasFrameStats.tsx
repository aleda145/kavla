import { useEffect } from "react";
import { atom, useEditor, useValue } from "tldraw";
import { canvasApiURL, editorToken } from "../client/canvasConnection";

export const canvasFpsReading = atom("Canvas frame timing", "… FPS");

function emptySample() {
  return {
    frame_count: 0,
    frame_window_ms: 0,
    max_frame_ms: 0,
    frames_over_50ms: 0,
    worst_frame_at: "",
    canvas_state: "",
  };
}

export function CanvasFrameStats({ documentId }: { documentId?: string }) {
  const editor = useEditor();
  const isDebugMode = useValue("isDebugMode", () => editor.getInstanceState().isDebugMode, [editor]);
  useEffect(() => {
    if (!isDebugMode) return;

    let previous = 0;
    let sample = emptySample();
    let worstAt = 0;
    let pending: typeof sample | null = null;
    let request: AbortController | null = null;
    let stopped = false;
    let failed = false;

    async function flush() {
      if (request || !pending || stopped || !documentId) return;
      const token = editorToken();
      const batch = pending;
      pending = null;
      if (!token) return;
      const controller = new AbortController();
      request = controller;
      const timeout = setTimeout(() => controller.abort(), 5000);
      try {
        // Diagnostics have their own request lifetime so they never block a save.
        const response = await fetch(canvasApiURL("/api/session/frame-stats"), {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Kavla-Editor": token, "X-Kavla-Document-ID": documentId },
          body: JSON.stringify(batch),
          signal: controller.signal,
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        failed = false;
      } catch (error) {
        if (!failed && !stopped) console.warn("Could not record canvas frame timing", error);
        failed = true;
      } finally {
        clearTimeout(timeout);
        request = null;
        void flush();
      }
    }

    function finishWindow() {
      if (!sample.frame_count) return;
      if (documentId && editorToken()) {
        sample.worst_frame_at = new Date(performance.timeOrigin + worstAt).toISOString();
        // Preserve hitches during slow requests in one bounded pending summary.
        if (pending) {
          sample.frame_count += pending.frame_count;
          sample.frame_window_ms += pending.frame_window_ms;
          sample.frames_over_50ms += pending.frames_over_50ms;
          if (pending.max_frame_ms > sample.max_frame_ms) {
            sample.max_frame_ms = pending.max_frame_ms;
            sample.worst_frame_at = pending.worst_frame_at;
            sample.canvas_state = pending.canvas_state;
          }
        }
        pending = sample;
        void flush();
      }
      sample = emptySample();
    }

    function onFrame() {
      if (document.hidden) return;
      const now = performance.now();
      if (previous) {
        const elapsed = now - previous;
        sample.frame_count++;
        sample.frame_window_ms += elapsed;
        if (elapsed > 50) sample.frames_over_50ms++;
        if (elapsed > sample.max_frame_ms) {
          sample.max_frame_ms = elapsed;
          worstAt = now;
          sample.canvas_state = editor.getPath();
        }
        if (sample.frame_window_ms >= 1000) {
          const fps = Math.round((1000 * sample.frame_count) / sample.frame_window_ms);
          canvasFpsReading.set(`${fps} FPS · ${Math.round(sample.max_frame_ms)} ms max`);
          finishWindow();
        }
      }
      previous = now;
    }

    const onVisibility = () => {
      if (document.hidden) finishWindow();
      previous = 0;
    };
    editor.on("frame", onFrame);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stopped = true;
      editor.off("frame", onFrame);
      document.removeEventListener("visibilitychange", onVisibility);
      request?.abort();
      canvasFpsReading.set("… FPS");
    };
  }, [editor, documentId, isDebugMode]);

  return null;
}
