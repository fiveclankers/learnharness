/**
 * Browser-safe RFC 4122 v4 UUID generator.
 *
 * `crypto.randomUUID()` is only exposed in secure contexts (HTTPS / localhost);
 * plain-HTTP LAN origins (e.g. `http://192.168.1.x:3000` on a phone) leave it
 * undefined, whereas `crypto.getRandomValues()` remains available.
 */
export function randomUuid(): string {
	const cryptoObj = globalThis.crypto;
	if (typeof cryptoObj?.randomUUID === "function") {
		return cryptoObj.randomUUID();
	}
	const bytes = new Uint8Array(16);
	if (typeof cryptoObj?.getRandomValues === "function") {
		cryptoObj.getRandomValues(bytes);
	} else {
		for (let i = 0; i < bytes.length; i++) {
			bytes[i] = Math.floor(Math.random() * 256);
		}
	}
	bytes[6] = (bytes[6]! & 0x0f) | 0x40;
	bytes[8] = (bytes[8]! & 0x3f) | 0x80;
	let hex = "";
	for (let i = 0; i < bytes.length; i++) {
		hex += bytes[i]!.toString(16).padStart(2, "0");
	}
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
