import { generateVAPIDKeys } from "web-push";

function main(): void {
  const keys = generateVAPIDKeys();
  const subject =
    process.env.VAPID_SUBJECT?.trim() || "mailto:tuananh@tanage.local";

  console.log(
    "# Paste these VAPID credentials into your `.env` (or `.env.local`) file:",
  );
  console.log(`VAPID_SUBJECT=${subject}`);
  console.log(`VAPID_PUBLIC_KEY=${keys.publicKey}`);
  console.log(`VAPID_PRIVATE_KEY=${keys.privateKey}`);
}

main();
