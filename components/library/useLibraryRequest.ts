"use client";
import { useLayoutEffect, useRef, useState } from "react";
import type { SearchOptions } from "@/lib/retrieval";

type RequestState<T> =
  | { status: "pending" }
  | { status: "ready"; data: T }
  | { status: "failed"; error: string };

/** The active request and its visible result belong to one owner, query and filter set. */
export function useLibraryRequest<Options extends SearchOptions, Result>(
  owner: string | null,
  options: Options,
  load: (options: Options, signal: AbortSignal) => Promise<Result>,
  fallback: string,
) {
  const [state, setState] = useState<RequestState<Result> | null>(null);
  const active = useRef<AbortController | null>(null);
  const identity = JSON.stringify(options);
  useLayoutEffect(() => {
    setState(null);
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, [owner, identity]);

  async function run() {
    if (!owner || !options.query.trim() || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setState({ status: "pending" });
    try {
      const data = await load(options, controller.signal);
      if (!controller.signal.aborted) setState({ status: "ready", data });
    } catch (error) {
      if (!controller.signal.aborted)
        setState({ status: "failed", error: error instanceof Error ? error.message : fallback });
    } finally {
      if (active.current === controller) active.current = null;
    }
  }

  return {
    busy: state?.status === "pending",
    result: state?.status === "ready" ? state.data : null,
    error: state?.status === "failed" ? state.error : "",
    run,
  };
}
