"use client";

import { iconSrc, type TagKey, type TopicKey } from "@/lib/library";

/** One of the library's own emoji: a small clay figure for a topic or a tag. */
export function Glyph({ k, size = 18, className = "" }: { k: TopicKey | TagKey; size?: number; className?: string }) {
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={iconSrc(k)} alt="" width={size} height={size} draggable={false} decoding="async" className={`glyph ${className}`} />;
}
