import { useEffect } from 'react';
import { SITE_CONFIG } from '@/lib/seo-config';

export interface SeoOptions {
  title: string;
  description?: string;
  image?: string | null;
  url?: string;
  type?: string;
  /** When provided, injects this object as a JSON-LD structured data block. */
  jsonLd?: Record<string, unknown> | Record<string, unknown>[];
  /** Published date (ISO) for article schema. */
  publishedTime?: string;
  /** Section / category for article schema. */
  section?: string;
}

/** Hard limit on meta description length for snippet display. */
const MAX_DESC = 155;

export function createSeoDescription(content?: string | null, fallbackTitle?: string): string {
  const clean = (content || "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[#*_>\`]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const sentences = clean.match(/[^.!?]+[.!?]+[”’"')\]]*(?=\s|$)|[^.!?]+$/g) || [];
  const complete = sentences.map((item) => item.trim()).filter((item) => /[.!?][”’"')\]]?$/.test(item));
  for (let start = 0; start < complete.length; start += 1) {
    let candidate = "";
    for (let end = start; end < Math.min(complete.length, start + 3); end += 1) {
      candidate = candidate ? candidate + " " + complete[end] : complete[end];
      if (candidate.length >= 140 && candidate.length <= MAX_DESC) return candidate;
      if (candidate.length > MAX_DESC) break;
    }
  }
  // Prefer a complete sentence, but keep even legacy fallback summaries
  // within the same metadata limit used by the server-rendered article page.
  const shortSentence = complete.find((item) => item.length <= MAX_DESC);
  if (shortSentence) return shortSentence;
  const longSentence = complete.find((item) => item.length > MAX_DESC);
  if (longSentence) return clamp(longSentence, MAX_DESC);
  return fallbackTitle ? clamp(fallbackTitle, MAX_DESC) : "";
}
export function createSeoTitle(headline: string): string {
  const cleanHeadline = String(headline || "").replace(/\s+/g, " ").trim();
  const suffix = " | USA Daily News";
  const availableHeadlineLength = 65 - suffix.length;
  if (!cleanHeadline) return "USA Daily News";
  if (cleanHeadline.length <= availableHeadlineLength) return cleanHeadline + suffix;

  let shortened = cleanHeadline.slice(0, availableHeadlineLength - 1).trimEnd();
  const wordBoundary = shortened.lastIndexOf(" ");
  if (wordBoundary >= Math.floor(availableHeadlineLength * 0.6)) {
    shortened = shortened.slice(0, wordBoundary).trimEnd();
  }
  return shortened + "…" + suffix;
}

function clamp(value: string, max: number): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  if (normalized.length <= max) return normalized;
  const prefix = normalized.slice(0, max - 1);
  const wordBoundary = prefix.lastIndexOf(" ");
  const end = wordBoundary >= Math.floor(max * 0.6) ? wordBoundary : prefix.length;
  return prefix.slice(0, end).trimEnd() + "…";
}

function setMeta(attr: 'name' | 'property', key: string, content: string) {
  let el = document.head.querySelector<HTMLMetaElement>(`meta[${attr}="${key}"]`);
  if (!el) {
    el = document.createElement('meta');
    el.setAttribute(attr, key);
    document.head.appendChild(el);
  }
  el.setAttribute('content', content);
}

function removeMeta(attr: 'name' | 'property', key: string) {
  document.head.querySelector(`meta[${attr}="${key}"]`)?.remove();
}

function setLink(rel: string, href: string) {
  let el = document.head.querySelector<HTMLLinkElement>(`link[rel="${rel}"]`);
  if (!el) {
    el = document.createElement('link');
    el.setAttribute('rel', rel);
    document.head.appendChild(el);
  }
  el.setAttribute('href', href);
}

function removeStaleJsonLd() {
  document.head
    .querySelectorAll('script[data-dynamic-jsonld], script[data-server-article-jsonld]')
    .forEach((el) => el.remove());
}

function injectJsonLd(data: Record<string, unknown> | Record<string, unknown>[]) {
  removeStaleJsonLd();
  const blocks = Array.isArray(data) ? data : [data];
  for (const block of blocks) {
    const script = document.createElement('script');
    script.type = 'application/ld+json';
    script.setAttribute('data-dynamic-jsonld', 'true');
    script.textContent = JSON.stringify(block);
    document.head.appendChild(script);
  }
}

/**
 * Updates document title, canonical link, Open Graph / Twitter meta tags, and
 * JSON-LD structured data on mount and whenever the options change.
 * Used on every page for per-route SEO.
 */
export function useSeo(opts: SeoOptions) {
  const title = opts.title;
  const description = opts.description ? clamp(opts.description, MAX_DESC) : SITE_CONFIG.description;
  const url = opts.url || window.location.href.split('#')[0];
  const omitImage = opts.image === null;
  const image = opts.image || SITE_CONFIG.ogImage;
  const type = opts.type || 'website';

  useEffect(() => {
    document.title = title;

    setMeta('name', 'description', description);

    setMeta('property', 'og:title', title);
    setMeta('property', 'og:description', description);
    setMeta('property', 'og:type', type);
    setMeta('property', 'og:url', url);
    if (omitImage) {
      removeMeta('property', 'og:image');
      removeMeta('property', 'og:image:alt');
      removeMeta('name', 'twitter:image');
      removeMeta('name', 'twitter:image:alt');
      setMeta('name', 'twitter:card', 'summary');
    } else {
      setMeta('property', 'og:image', image);
      setMeta('property', 'og:image:alt', opts.title);
      setMeta('name', 'twitter:card', 'summary_large_image');
      setMeta('name', 'twitter:image', image);
      setMeta('name', 'twitter:image:alt', opts.title);
    }
    setMeta('property', 'og:site_name', SITE_CONFIG.name);
    setMeta('property', 'og:locale', 'en_US');
    setMeta('name', 'twitter:title', title);
    setMeta('name', 'twitter:description', description);

    if (opts.publishedTime) {
      setMeta('property', 'article:published_time', opts.publishedTime);
    } else {
      removeMeta('property', 'article:published_time');
    }
    if (opts.section) {
      setMeta('property', 'article:section', opts.section);
    } else {
      removeMeta('property', 'article:section');
    }

    setLink('canonical', url);

    if (opts.jsonLd) {
      injectJsonLd(opts.jsonLd);
    } else {
      removeStaleJsonLd();
    }
  }, [title, description, url, image, omitImage, type, opts.publishedTime, opts.section, opts.jsonLd]);
}
