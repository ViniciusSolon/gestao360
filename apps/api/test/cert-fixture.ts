import forge from 'node-forge';

/**
 * Certificado A1 de teste, gerado na hora (não é de verdade, não vale em lugar nenhum):
 * e-CNPJ com o CNPJ no campo próprio (2.16.76.1.3.3) e a política A1 da ICP-Brasil.
 */
let keys: forge.pki.rsa.KeyPair | null = null;

export function testPfx(o: {
  cnpj?: string | null; password?: string; holder?: string; policy?: string | null;
  notBefore?: Date; notAfter?: Date; withKey?: boolean;
} = {}): string {
  keys ??= forge.pki.rsa.generateKeyPair(1024);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01' + Math.floor(Math.random() * 1e8).toString(16);
  cert.validity.notBefore = o.notBefore ?? new Date(Date.now() - 86400000);
  cert.validity.notAfter = o.notAfter ?? new Date(Date.now() + 300 * 86400000);
  const cnpj = o.cnpj === undefined ? '11222333000181' : o.cnpj;
  const holder = o.holder ?? 'EMPRESA TESTE LTDA';
  const attrs = [{ name: 'commonName', value: cnpj ? `${holder}:${cnpj}` : holder }, { name: 'countryName', value: 'BR' }];
  cert.setSubject(attrs);
  cert.setIssuer([{ name: 'commonName', value: 'AC TESTE' }]);
  const a = forge.asn1;
  const otherName = (oid: string, value: string) => a.create(a.Class.CONTEXT_SPECIFIC, 0, true, [
    a.create(a.Class.UNIVERSAL, a.Type.OID, false, a.oidToDer(oid).getBytes()),
    a.create(a.Class.CONTEXT_SPECIFIC, 0, true, [a.create(a.Class.UNIVERSAL, a.Type.OCTETSTRING, false, value)]),
  ]);
  const san = a.create(a.Class.UNIVERSAL, a.Type.SEQUENCE, true, [
    otherName('2.16.76.1.3.4', '010119800000000000000000000000000000000000000'),
    ...(cnpj ? [otherName('2.16.76.1.3.3', cnpj)] : [otherName('2.16.76.1.3.1', '01011980123456789010000000000000000000000')]),
  ]);
  const exts: any[] = [{ id: '2.5.29.17', value: a.toDer(san).getBytes() }];
  const policy = o.policy === undefined ? '2.16.76.1.2.1.51' : o.policy;
  if (policy) {
    const pol = a.create(a.Class.UNIVERSAL, a.Type.SEQUENCE, true, [
      a.create(a.Class.UNIVERSAL, a.Type.SEQUENCE, true, [a.create(a.Class.UNIVERSAL, a.Type.OID, false, a.oidToDer(policy).getBytes())]),
    ]);
    exts.push({ id: '2.5.29.32', value: a.toDer(pol).getBytes() });
  }
  cert.setExtensions(exts);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  const p12 = forge.pkcs12.toPkcs12Asn1(o.withKey === false ? null : keys.privateKey, [cert], o.password ?? 'senha-do-cert', { algorithm: '3des' });
  return Buffer.from(a.toDer(p12).getBytes(), 'binary').toString('base64');
}
