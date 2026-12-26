/**
 * A self-signed ECDSA P-256 certificate, as browsers make for a peer connection: X.509 in DER and
 * its key in PKCS#8. A peer checks it against the fingerprint in the description and nothing else.
 *
 * Made with WebCrypto because the stack's own generator pulls a C library into the build.
 */
export declare function makeCertificate(): Promise<{
    certificate: Uint8Array<ArrayBuffer>;
    privateKey: Uint8Array<ArrayBuffer>;
}>;
