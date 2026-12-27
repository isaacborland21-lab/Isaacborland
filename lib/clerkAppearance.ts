// Shared look for Clerk's sign-in box on /sign-in and /crew. Client-safe (no server imports).
//
// The site's colors are CSS variables that change with the season, and Clerk can't read a CSS variable to work out
// its own text and border shades. It fell back to black, so the "Apple" and "Google" button labels (and the Apple
// logo) were dark gray on the dark card and nearly invisible. colorNeutral plus the element styles below set them
// explicitly so they read clearly on every season's background.

const mono = "'IBM Plex Mono', monospace";
const sans = "'IBM Plex Sans', sans-serif";

export const clerkAppearance = {
  variables: {
    colorPrimary: "#5ec6ff",
    colorTextOnPrimaryBackground: "#06182b",
    colorBackground: "var(--surface)",
    colorText: "var(--text)",
    colorTextSecondary: "var(--text-dim)",
    colorInputBackground: "var(--bg)",
    colorInputText: "var(--text)",
    colorNeutral: "#ffffff",
    borderRadius: "6px",
    fontFamily: sans,
  },
  elements: {
    card: { border: "1px solid var(--surface-border)", boxShadow: "none" },
    headerTitle: { fontFamily: mono },
    footer: { display: "none" },
    socialButtonsBlockButton: {
      backgroundColor: "var(--bg)",
      border: "1px solid var(--surface-border)",
      color: "var(--text)",
    },
    socialButtonsBlockButtonText: { color: "var(--text)", fontWeight: 500 },
    // Apple's logo is black; flip it to white on the dark button.
    socialButtonsProviderIcon__apple: { filter: "invert(1)" },
    dividerLine: { backgroundColor: "var(--surface-border)" },
    dividerText: { color: "var(--text-dim)" },
    formFieldLabel: { color: "var(--text)" },
    identityPreviewText: { color: "var(--text)" },
    identityPreviewEditButton: { color: "var(--accent)" },
    formResendCodeLink: { color: "var(--accent)" },
    otpCodeFieldInput: { color: "var(--text)", borderColor: "var(--surface-border)" },
  },
};
