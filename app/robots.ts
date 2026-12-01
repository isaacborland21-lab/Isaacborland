import type { MetadataRoute } from "next";

// The site is private (invite-only), so ask search engines not to index any of it.
export default function robots(): MetadataRoute.Robots {
  return { rules: { userAgent: "*", disallow: "/" } };
}
