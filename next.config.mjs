/** @type {import('next').NextConfig} */

// Basic browser protections on every page and API response. No Content-Security-Policy yet: the site loads
// map tiles, pdf.js and Clerk from other hosts, and a wrong CSP would break those pages.
const securityHeaders = [
  // Nobody can show the site inside a frame on another site (stops click-jacking on the sign-in and admin pages).
  { key: "X-Frame-Options", value: "DENY" },
  // Browsers must trust the content type the server sends (an uploaded file can't be run as a script).
  { key: "X-Content-Type-Options", value: "nosniff" },
  // Other sites only see the domain a visitor came from, never the full path (share-map links stay private).
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  // Location and camera stay available to the site itself (crew photos and GPS); microphone is off.
  { key: "Permissions-Policy", value: "camera=(self), geolocation=(self), microphone=()" },
];

const nextConfig = {
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
};

export default nextConfig;
