use base64::{engine::general_purpose::STANDARD as BASE64, Engine};

const MAX_PLAIN_LEN: usize = 1024;
const MAX_CIPHER_LEN: usize = 8192;

#[tauri::command]
pub fn vault_encrypt(base64_plain: String) -> Option<String> {
    if base64_plain.is_empty() || base64_plain.len() > MAX_PLAIN_LEN {
        return None;
    }
    dpapi_encrypt(base64_plain.as_bytes()).map(|cipher| BASE64.encode(cipher))
}

#[tauri::command]
pub fn vault_decrypt(base64_cipher: String) -> Option<String> {
    if base64_cipher.is_empty() || base64_cipher.len() > MAX_CIPHER_LEN {
        return None;
    }
    let raw_cipher = BASE64.decode(base64_cipher.as_bytes()).ok()?;
    let plain_bytes = dpapi_decrypt(&raw_cipher)?;
    String::from_utf8(plain_bytes).ok()
}

#[cfg(windows)]
fn dpapi_encrypt(data: &[u8]) -> Option<Vec<u8>> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::{LocalFree, HLOCAL};
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    let input = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(data.len()).ok()?,
        pbData: data.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: null_mut(),
    };

    let ok = unsafe {
        CryptProtectData(
            &input,
            null(),
            null(),
            null(),
            null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };

    if ok == 0 || output.pbData.is_null() {
        return None;
    }

    let result = unsafe {
        let slice = std::slice::from_raw_parts(output.pbData, output.cbData as usize);
        let vec = slice.to_vec();
        LocalFree(output.pbData as HLOCAL);
        vec
    };

    Some(result)
}

#[cfg(windows)]
fn dpapi_decrypt(data: &[u8]) -> Option<Vec<u8>> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::{LocalFree, HLOCAL};
    use windows_sys::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    let input = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(data.len()).ok()?,
        pbData: data.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: null_mut(),
    };

    let ok = unsafe {
        CryptUnprotectData(
            &input,
            null_mut(),
            null(),
            null(),
            null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };

    if ok == 0 || output.pbData.is_null() {
        return None;
    }

    let result = unsafe {
        let slice = std::slice::from_raw_parts(output.pbData, output.cbData as usize);
        let vec = slice.to_vec();
        LocalFree(output.pbData as HLOCAL);
        vec
    };

    Some(result)
}

#[cfg(not(windows))]
fn dpapi_encrypt(_data: &[u8]) -> Option<Vec<u8>> {
    None
}

#[cfg(not(windows))]
fn dpapi_decrypt(_data: &[u8]) -> Option<Vec<u8>> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_empty_and_oversized_inputs() {
        assert_eq!(vault_encrypt(String::new()), None);
        assert_eq!(vault_encrypt("a".repeat(MAX_PLAIN_LEN + 1)), None);
        assert_eq!(vault_decrypt(String::new()), None);
        assert_eq!(vault_decrypt("a".repeat(MAX_CIPHER_LEN + 1)), None);
    }

    #[cfg(windows)]
    #[test]
    fn dpapi_roundtrip() {
        let secret = "dGVzdC1zZWNyZXQta2V5";
        let encrypted = vault_encrypt(secret.to_string()).expect("DPAPI encrypt should succeed");
        assert_ne!(encrypted, secret);
        let decrypted = vault_decrypt(encrypted).expect("DPAPI decrypt should succeed");
        assert_eq!(decrypted, secret);
    }
}
