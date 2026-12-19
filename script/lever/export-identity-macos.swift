// Exports one signing identity, a certificate and its private key, from your keychains as a .p12, for
// set-macos-secrets.sh. Unlike `security export`, which takes every identity in a keychain, it takes only the one
// whose certificate has the given SHA-1. macOS asks you to allow the private key's export.
//
//   swiftc -o lever-export-identity script/lever/export-identity-macos.swift
//   LEVER_P12_PASSWORD=... lever-export-identity <certificate SHA-1> <out.p12> [keychain]
//
// The .p12 is written with mode 0600 and encrypted with LEVER_P12_PASSWORD. A keychain path limits the search to
// that keychain; without one it searches your keychain list.
import CryptoKit
import Foundation
import Security

func fail(_ message: String) -> Never {
  FileHandle.standardError.write(Data("lever-export-identity: \(message)\n".utf8))
  exit(1)
}

func describe(_ status: OSStatus) -> String {
  (SecCopyErrorMessageString(status, nil) as String?) ?? "OSStatus \(status)"
}

let args = CommandLine.arguments
guard args.count == 3 || args.count == 4 else {
  fail("usage: lever-export-identity <certificate SHA-1> <out.p12> [keychain]")
}
let want = args[1].uppercased()
let out = args[2]
guard want.range(of: "^[0-9A-F]{40}$", options: .regularExpression) != nil else { fail("\(args[1]) is not a SHA-1") }
guard let password = ProcessInfo.processInfo.environment["LEVER_P12_PASSWORD"], !password.isEmpty else {
  fail("set LEVER_P12_PASSWORD")
}

var query: [String: Any] = [
  kSecClass as String: kSecClassIdentity,
  kSecMatchLimit as String: kSecMatchLimitAll,
  kSecReturnRef as String: true,
]
if args.count == 4 {
  var keychain: SecKeychain?
  let status = SecKeychainOpen(args[3], &keychain)
  guard status == errSecSuccess, let keychain else { fail("can't open \(args[3]): \(describe(status))") }
  query[kSecMatchSearchList as String] = [keychain]
}

var found: CFTypeRef?
let status = SecItemCopyMatching(query as CFDictionary, &found)
guard status == errSecSuccess, let identities = found as? [SecIdentity] else {
  fail("no signing identities found: \(describe(status))")
}

func sha1(_ identity: SecIdentity) -> String? {
  var certificate: SecCertificate?
  guard SecIdentityCopyCertificate(identity, &certificate) == errSecSuccess, let certificate else { return nil }
  let der = SecCertificateCopyData(certificate) as Data
  return Insecure.SHA1.hash(data: der).map { String(format: "%02X", $0) }.joined()
}

guard let identity = identities.first(where: { sha1($0) == want }) else { fail("no identity has certificate \(want)") }

let passphrase = password as CFString
var parameters = SecItemImportExportKeyParameters()
parameters.version = UInt32(SEC_KEY_IMPORT_EXPORT_PARAMS_VERSION)
parameters.passphrase = Unmanaged.passUnretained(passphrase as AnyObject)
var exported: CFData?
let exportStatus = SecItemExport(identity, .formatPKCS12, [], &parameters, &exported)
guard exportStatus == errSecSuccess, let exported else { fail("macOS didn't export it: \(describe(exportStatus))") }

guard FileManager.default.createFile(atPath: out, contents: exported as Data, attributes: [.posixPermissions: 0o600])
else { fail("can't write \(out)") }
