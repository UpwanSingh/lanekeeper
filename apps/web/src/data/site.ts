// Structured data (schema.org JSON-LD) for the pages that have a type Google documents: Organization and
// WebSite on the home page, SoftwareApplication for the CLI, BlogPosting for posts, BreadcrumbList on docs.
// Everything here restates what the page already says; nothing is a claim the page doesn't make. FAQPage is
// left out on purpose: Google stopped showing FAQ rich results in May 2026.
import cli from "../generated/cli.json";

export const SITE = {
  name: "Lanekeeper",
  /** From astro.config.mjs (SITE_URL; scripts/site-url.ts). */
  url: new URL(import.meta.env.SITE).origin,
  tagline: "Lanekeeper keeps every AI coding agent in its lane.",
  /** The repository the docs, plugin marketplace and footer point at. */
  repo: "https://github.com/UpwanSingh/lanekeeper",
  /** Mailboxes at the domain (Cloudflare Email Routing; SETUP.md). */
  email: {
    security: "security@lanekeeper.dev",
    privacy: "privacy@lanekeeper.dev",
    legal: "legal@lanekeeper.dev",
    sales: "sales@lanekeeper.dev",
  },
  /** GitHub's private vulnerability reporting, the second way to report (once the repository is public). */
  securityAdvisories: "https://github.com/UpwanSingh/lanekeeper/security/advisories/new",
} as const;

type JsonLd = Record<string, unknown>;

const ORGANIZATION_ID = `${SITE.url}/#organization`;

export function organization(): JsonLd {
  return {
    "@context": "https://schema.org",
    "@type": "Organization",
    "@id": ORGANIZATION_ID,
    name: SITE.name,
    url: SITE.url,
    logo: `${SITE.url}/favicon.svg`,
    sameAs: [SITE.repo, "https://www.npmjs.com/package/lanekeeper"],
    contactPoint: {
      "@type": "ContactPoint",
      contactType: "technical support",
      url: `${SITE.repo}/issues`,
    },
  };
}

export function website(): JsonLd {
  return {
    "@context": "https://schema.org",
    "@type": "WebSite",
    name: SITE.name,
    url: SITE.url,
    publisher: { "@id": ORGANIZATION_ID },
  };
}

/** The CLI as Google's SoftwareApplication type (no rating: there are no reviews to cite, so no rich result). */
export function softwareApplication(description: string): JsonLd {
  return {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    name: SITE.name,
    description,
    url: SITE.url,
    applicationCategory: "DeveloperApplication",
    operatingSystem: "macOS, Linux, Windows",
    softwareVersion: cli.version,
    license: "https://www.apache.org/licenses/LICENSE-2.0",
    installUrl: `${SITE.url}/docs/quick-start`,
    offers: { "@type": "Offer", price: 0, priceCurrency: "USD" },
    author: { "@id": ORGANIZATION_ID },
  };
}

export function blogPosting(post: {
  url: string;
  title: string;
  description: string;
  date: Date;
  author: string;
  image: string;
}): JsonLd {
  return {
    "@context": "https://schema.org",
    "@type": "BlogPosting",
    mainEntityOfPage: post.url,
    headline: post.title,
    description: post.description,
    image: post.image,
    datePublished: post.date.toISOString(),
    author: { "@type": "Organization", name: post.author, url: SITE.url },
    publisher: { "@id": ORGANIZATION_ID },
  };
}

export function softwareSourceCode(): JsonLd {
  return {
    "@context": "https://schema.org",
    "@type": "SoftwareSourceCode",
    name: SITE.name,
    codeRepository: SITE.repo,
    programmingLanguage: "TypeScript",
    runtimePlatform: "Node.js",
    license: "https://www.apache.org/licenses/LICENSE-2.0",
    author: { "@id": ORGANIZATION_ID },
  };
}

/** `crumbs` in order, each a name and its URL path; the last one is the current page and needs no URL. */
export function breadcrumbs(crumbs: { name: string; path?: string }[]): JsonLd {
  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: crumbs.map((c, i) => ({
      "@type": "ListItem",
      position: i + 1,
      name: c.name,
      ...(c.path ? { item: `${SITE.url}${c.path}` } : {}),
    })),
  };
}
