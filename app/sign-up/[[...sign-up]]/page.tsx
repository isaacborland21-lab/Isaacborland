import { SignUp } from "@clerk/nextjs";
import { clerkAppearance } from "@/lib/clerkAppearance";

// Where an invitation email's link lands. Sign-up is invite-only (restricted in Clerk), so this only works with the
// invitation in the link; Clerk reads it, fills in the email and copies the invited access onto the new account.
// Without an invitation Clerk shows that sign-up is restricted.

const mono = "'IBM Plex Mono', monospace";
const sans = "'IBM Plex Sans', sans-serif";

export default function SignUpPage() {
  return (
    <main
      style={{
        minHeight: "100vh",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        padding: "64px 24px",
      }}
    >
      <div style={{ maxWidth: 420, width: "100%", textAlign: "center", marginBottom: 28 }}>
        <p style={{ fontFamily: mono, fontSize: 13, color: "var(--text-dim)", margin: "0 0 16px" }}>isaacborland.com</p>
        <h1 style={{ fontFamily: mono, fontWeight: 600, fontSize: 26, lineHeight: 1.3, margin: "0 0 12px" }}>You&apos;re invited</h1>
        <p style={{ fontFamily: sans, fontSize: 14, lineHeight: 1.6, color: "var(--text-dim)", margin: 0 }}>
          Make your account to get started. Use the same email the invite was sent to.
        </p>
      </div>
      <SignUp routing="path" path="/sign-up" signInUrl="/sign-in" forceRedirectUrl="/" appearance={clerkAppearance} />
      <a href="/sign-in" style={{ fontFamily: mono, fontSize: 13, color: "var(--text-dim)", marginTop: 24 }}>
        Already have an account? Sign in
      </a>
    </main>
  );
}
