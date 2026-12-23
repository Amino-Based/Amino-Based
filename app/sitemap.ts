import type { MetadataRoute } from "next";
import { headers } from "next/headers";
import { getPayload } from "payload";
import config from "@payload-config";
import { siteUrl } from "@/lib/siteUrl";
import { isIndexableRequest, resolveRequestHost } from "@/lib/indexability";
import { toShopCardProducts } from "@/lib/shopCardProduct";
import type { ShopProduct } from "@/lib/types/shop";
import { DEFAULT_RESEARCH_BLOGS } from "@/lib/defaultBlogs";

const STATIC_ROUTES: Array<{ path: string; priority: number; changeFrequency: MetadataRoute.Sitemap[number]["changeFrequency"] }> = [
  { path: "", priority: 1, changeFrequency: "daily" },
  { path: "/shop", priority: 0.9, changeFrequency: "daily" },
  { path: "/blog", priority: 0.7, changeFrequency: "daily" },
  { path: "/about-us", priority: 0.6, changeFrequency: "monthly" },
  { path: "/contact-us", priority: 0.5, changeFrequency: "monthly" },
  { path: "/faq", priority: 0.6, changeFrequency: "monthly" },
  { path: "/certificates", priority: 0.6, changeFrequency: "monthly" },
  { path: "/peptide-calculator", priority: 0.6, changeFrequency: "monthly" },
  { path: "/affiliates", priority: 0.5, changeFrequency: "monthly" },
  { path: "/military-discount", priority: 0.5, changeFrequency: "monthly" },
  { path: "/privacy-policy", priority: 0.3, changeFrequency: "yearly" },
  { path: "/terms-and-conditions", priority: 0.3, changeFrequency: "yearly" },
  { path: "/refund-policy", priority: 0.3, changeFrequency: "yearly" },
  { path: "/shipping-policy", priority: 0.3, changeFrequency: "yearly" },
  { path: "/medical-disclaimer", priority: 0.3, changeFrequency: "yearly" },
];

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  // Same two-axis gate as robots.ts, so the two can never contradict each other.
  // Previously this route had no gate at all and happily published 65 URLs while
  // robots.txt was serving `Disallow: /`. An empty sitemap is the correct answer
  // for a host that is not allowed to be crawled.
  //
  // `headers()` is a Request-time API, so this route is evaluated per request
  // rather than cached once and replayed to every hostname.
  const headerList = await headers();
  if (!isIndexableRequest(resolveRequestHost(headerList))) {
    return [];
  }

  const payload = await getPayload({ config });

  const entries: MetadataRoute.Sitemap = STATIC_ROUTES.map((route) => ({
    url: `${siteUrl}${route.path ? (route.path.startsWith("/") ? route.path : `/${route.path}`) : ""}`,
    lastModified: new Date(),
    changeFrequency: route.changeFrequency,
    priority: route.priority,
  }));

  try {
    const products = await payload.find({
      collection: "products",
      where: { and: [{ status: { equals: "active" } }, { isVisible: { equals: true } }] },
      limit: 1000,
      depth: 0,
    });
    const canonicalCards = toShopCardProducts(products.docs as unknown as ShopProduct[]);
    for (const card of canonicalCards) {
      if (!card.slug) continue;
      entries.push({
        url: `${siteUrl}/product/${card.slug}`,
        lastModified: new Date(),
        changeFrequency: "weekly",
        priority: 0.8,
      });
    }
  } catch (err) {
    console.error("sitemap: failed to load products:", err);
  }

  try {
    const posts = await payload.find({
      collection: "blog-posts",
      where: { status: { equals: "published" } },
      limit: 1000,
      depth: 0,
    });
    // The blog pages fall back to the built-in articles when the database has none,
    // so the sitemap has to list the same ones.
    const listed: Array<{ slug?: string | null; updatedAt?: string | null }> = posts.docs.length
      ? posts.docs
      : DEFAULT_RESEARCH_BLOGS;
    for (const post of listed) {
      if (!post.slug) continue;
      const cleanSlug = String(post.slug).replace(/^\/+/, "");
      entries.push({
        url: `${siteUrl}/blog/${cleanSlug}`,
        lastModified: post.updatedAt ? new Date(post.updatedAt) : new Date(),
        changeFrequency: "monthly",
        priority: 0.6,
      });
    }
  } catch (err) {
    console.error("sitemap: failed to load blog posts:", err);
  }

  return entries;
}
