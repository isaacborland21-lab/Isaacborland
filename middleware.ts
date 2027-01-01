import { clerkMiddleware, createRouteMatcher } from "@clerk/nextjs/server";

// The sign-in page (and its nested Clerk routes, e.g. factor-two auth) is
// the only route a human visits without a signed-in session — everything
// else redirects to it. The Clerk webhook is a separate case: it's called
// server-to-server by Clerk itself, with no browser session, and verifies
// its own authenticity via a svix signature inside the route handler.
// The live client map (/share/map/<token>) is public on purpose: anyone with the private link can view it.
// Its API only returns finished tags for that link's city, with no crew names, notes, photos or prices.
// Sidewalk photo links for Google My Maps (/api/sidewalks/mymaps/photo/<sig>/<name>) are public on purpose: My Maps can't
// sign in. Each link only opens with the signature the owner's My Maps export put in it.
// robots.txt and the home-screen manifest must load without a session (search engines and the phone fetch them signed out).
// The privacy policy (/privacy) is public because the App Store needs a link anyone can open.
const isPublicRoute = createRouteMatcher(["/sign-in(.*)", "/crew(.*)", "/api/webhooks/clerk", "/share/map/(.*)", "/api/share/map/(.*)", "/api/sidewalks/mymaps/photo/(.*)", "/robots.txt", "/manifest.webmanifest", "/privacy"]);

export default clerkMiddleware((auth, req) => {
  if (!isPublicRoute(req)) {
    auth().protect();
  }
});

export const config = {
  matcher: [
    // Skip Next.js internals and all static files, unless found in search params
    "/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)",
    // Always run for API routes
    "/(api|trpc)(.*)",
  ],
};
