import type { MetadataRoute } from "next";

// Lets crew "Add to Home Screen" with a proper name and icon instead of a blank tile.
// It opens on the crew page, since that's what the phones are used for.
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Isaac Borland · Crew",
    short_name: "Crew",
    description: "Crew logging: graffiti, work orders, lawn care, snow removal and sidewalks.",
    start_url: "/crew",
    display: "standalone",
    background_color: "#08111f",
    theme_color: "#08111f",
    icons: [
      { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
}
