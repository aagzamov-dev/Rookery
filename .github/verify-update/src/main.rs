use base64::{engine::general_purpose::STANDARD, Engine};
use minisign_verify::{PublicKey, Signature};
use std::io::{self, Read};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args().skip(1);
    let key = STANDARD.decode(args.next().ok_or("Missing public key")?)?;
    let signature = STANDARD.decode(args.next().ok_or("Missing signature")?)?;
    let version = args.next().ok_or("Missing version")?;
    let key = PublicKey::decode(std::str::from_utf8(&key)?)?;
    let signature = Signature::decode(std::str::from_utf8(&signature)?)?;
    let mut bytes = Vec::new();
    io::stdin().read_to_end(&mut bytes)?;
    key.verify(&bytes, &signature, true)?;
    // Only the verified comment binds these bytes to an announced version.
    let mut versions = signature
        .trusted_comment()
        .split('\t')
        .filter_map(|field| field.strip_prefix("version:"));
    match (versions.next(), versions.next()) {
        (Some(v), None) if v.strip_prefix('v').unwrap_or(v) == version => {}
        // Previously released installers may predate signed versions.
        (None, None) => {
            let parts = version
                .split('.')
                .map(str::parse::<u32>)
                .collect::<Result<Vec<_>, _>>()?;
            if parts.len() != 3 || parts.as_slice() > &[1, 4, 1] {
                return Err("Missing signed version".into());
            }
        }
        _ => return Err("Mismatched signed version".into()),
    }
    Ok(())
}
