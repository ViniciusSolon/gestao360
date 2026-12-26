/**
 * Confere um certificado digital A1 (arquivo .pfx/.p12) antes de mandá-lo para a Focus NFe.
 *
 * Só em memória: nada aqui grava o arquivo ou a senha. Devolve o mínimo para guardar
 * (CNPJ, titular e validade) e os motivos de recusa em português:
 *   - a senha abre o arquivo e há uma chave privada com o certificado dela;
 *   - é um e-CNPJ da ICP-Brasil (CNPJ no campo próprio 2.16.76.1.3.3) e é A1 (política
 *     2.16.76.1.2.1.x; A3 fica em cartão/token e não serve aqui);
 *   - está dentro da validade.
 * A cadeia até a raiz da ICP-Brasil é conferida pela Focus/SEFAZ no uso.
 */
import forge from 'node-forge';

export const CERT_MAX_BYTES = 200 * 1024;

const OID_SAN = '2.5.29.17';
const OID_POLICIES = '2.5.29.32';
const OID_CNPJ = '2.16.76.1.3.3';
const OID_A1 = '2.16.76.1.2.1.';
const OID_A3 = '2.16.76.1.2.3.';
const OID_A4 = '2.16.76.1.2.4.';

export class CertificateError extends Error {
  constructor(public code: string, message: string) { super(message); }
}

export interface CertificateInfo {
  cnpj: string;
  holder: string;
  validFrom: Date;
  validUntil: Date;
}

/** Todos os OIDs e strings dentro de uma extensão (DER), em ordem. */
function walk(node: forge.asn1.Asn1, out: { oids: string[]; strings: { after: string | null; value: string }[] }, lastOid: { v: string | null }) {
  if (node.type === forge.asn1.Type.OID && typeof node.value === 'string') {
    const oid = forge.asn1.derToOid(node.value);
    out.oids.push(oid);
    lastOid.v = oid;
    return;
  }
  if (Array.isArray(node.value)) {
    for (const ch of node.value) walk(ch, out, lastOid);
    return;
  }
  if (typeof node.value === 'string' && node.tagClass === forge.asn1.Class.UNIVERSAL
    && [forge.asn1.Type.OCTETSTRING, forge.asn1.Type.PRINTABLESTRING, forge.asn1.Type.UTF8, forge.asn1.Type.IA5STRING].includes(node.type)) {
    out.strings.push({ after: lastOid.v, value: node.value });
  }
}

function extensionDer(cert: forge.pki.Certificate, oid: string): string | null {
  const ext = (cert.extensions as { id: string; value: string }[]).find((e) => e.id === oid);
  return ext ? ext.value : null;
}

function parseExtension(cert: forge.pki.Certificate, oid: string) {
  const der = extensionDer(cert, oid);
  const out = { oids: [] as string[], strings: [] as { after: string | null; value: string }[] };
  if (!der) return out;
  try {
    walk(forge.asn1.fromDer(der), out, { v: null });
  } catch {
    /* extensão ilegível: trata como ausente */
  }
  return out;
}

/** CNPJ do e-CNPJ: no nome alternativo, logo após o OID 2.16.76.1.3.3 (14 dígitos). */
function cnpjOf(cert: forge.pki.Certificate): string | null {
  const san = parseExtension(cert, OID_SAN);
  for (const s of san.strings) {
    if (s.after !== OID_CNPJ) continue;
    const d = s.value.replace(/\D/g, '');
    if (/^[0-9]{14}$/.test(d)) return d;
  }
  return null;
}

function utf8(s: string): string {
  try { return forge.util.decodeUtf8(s); } catch { return s; }
}

export function inspectCertificate(fileBase64: string, password: string, now = new Date()): CertificateInfo {
  const clean = fileBase64.replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]+=*$/.test(clean)) throw new CertificateError('cert_invalid_file', 'O arquivo não é um certificado .pfx ou .p12.');
  const bin = Buffer.from(clean, 'base64');
  if (bin.length < 100) throw new CertificateError('cert_invalid_file', 'O arquivo não é um certificado .pfx ou .p12.');
  if (bin.length > CERT_MAX_BYTES) throw new CertificateError('cert_invalid_file', 'Arquivo grande demais para um certificado A1.');

  let p12: forge.pkcs12.Pkcs12Pfx;
  try {
    const asn1 = forge.asn1.fromDer(forge.util.createBuffer(bin.toString('binary')));
    p12 = forge.pkcs12.pkcs12FromAsn1(asn1, true, password);
  } catch (e) {
    const msg = String((e as Error)?.message ?? '');
    if (/password|MAC|decrypt/i.test(msg)) throw new CertificateError('cert_bad_password', 'A senha não abre o certificado. Confira a senha (maiúsculas e minúsculas contam).');
    throw new CertificateError('cert_invalid_file', 'Não foi possível abrir o arquivo. Envie o certificado A1 no formato .pfx ou .p12.');
  }

  const keyBags = [
    ...(p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag] ?? []),
    ...(p12.getBags({ bagType: forge.pki.oids.keyBag })[forge.pki.oids.keyBag] ?? []),
  ];
  const key = keyBags.find((b) => b.key)?.key as forge.pki.rsa.PrivateKey | undefined;
  if (!key) throw new CertificateError('cert_no_key', 'O arquivo não tem a chave privada. Exporte o certificado A1 “com a chave privada”.');
  const certs = (p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag] ?? [])
    .map((b) => b.cert).filter((c): c is forge.pki.Certificate => !!c);
  // o certificado da chave (os outros do arquivo são da cadeia da autoridade)
  const cert = certs.find((c) => {
    const pub = c.publicKey as forge.pki.rsa.PublicKey;
    return pub?.n && key.n && pub.n.equals(key.n);
  });
  if (!cert) throw new CertificateError('cert_no_key', 'O arquivo não tem o certificado da chave privada.');

  const policies = parseExtension(cert, OID_POLICIES).oids;
  if (policies.some((o) => o.startsWith(OID_A3) || o.startsWith(OID_A4))) {
    throw new CertificateError('cert_not_a1', 'Este é um certificado A3 (cartão ou token). Para emitir pelo Lever é preciso o A1 (arquivo).');
  }
  const cnpj = cnpjOf(cert);
  if (!cnpj) throw new CertificateError('cert_not_ecnpj', 'Este certificado não é um e-CNPJ. Envie o certificado A1 da empresa (e-CNPJ), não o de pessoa física.');
  if (!policies.some((o) => o.startsWith(OID_A1))) {
    throw new CertificateError('cert_not_a1', 'Não foi possível confirmar que é um certificado A1 da ICP-Brasil.');
  }

  const validFrom = cert.validity.notBefore;
  const validUntil = cert.validity.notAfter;
  if (validUntil.getTime() <= now.getTime()) {
    throw new CertificateError('cert_expired', `Este certificado venceu em ${validUntil.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' })}. Envie o certificado renovado.`);
  }
  if (validFrom.getTime() > now.getTime()) throw new CertificateError('cert_not_yet_valid', 'Este certificado ainda não começou a valer.');

  const cn = String(cert.subject.getField('CN')?.value ?? '');
  const holder = utf8(cn).replace(/:\s*[0-9]{14}\s*$/, '').trim().slice(0, 200) || 'Titular sem nome';
  return { cnpj, holder, validFrom, validUntil };
}
