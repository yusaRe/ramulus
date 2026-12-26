function base64UrlToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const padded = base64Url.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (base64Url.length % 4)) % 4);
  const raw = atob(padded);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function bytesToBase64Url(buf: ArrayBuffer | null): string {
  if (!buf) return "";
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.byteLength; i++) bin += String.fromCharCode(bytes[i] ?? 0);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function supportsBrowserPush() {
  return (
    typeof window !== "undefined" &&
    typeof navigator !== "undefined" &&
    !!navigator.serviceWorker &&
    "PushManager" in window &&
    typeof Notification !== "undefined"
  );
}

/** The subscription and both keys stay in the receiving browser. */
export async function browserPushRegistration(publicKey: string, platform: string, active: () => boolean = () => true) {
  const permission = Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
  if (permission !== "granted") return null;
  const registration = await navigator.serviceWorker.getRegistration();
  if (!registration?.active || !active()) return null;
  const current = await registration.pushManager.getSubscription();
  if (!active()) return null;
  const subscription =
    current ??
    (await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: base64UrlToUint8Array(publicKey),
    }));
  const p256dh = bytesToBase64Url(subscription.getKey("p256dh"));
  const auth = bytesToBase64Url(subscription.getKey("auth"));
  if (!p256dh || !auth || !active()) return null;
  return { endpoint: subscription.endpoint, p256dh, auth, deviceLabel: navigator.platform || "Browser", platform };
}
