#[cfg(test)]
use std::collections::HashMap;
#[cfg(test)]
use std::sync::Mutex;

pub const SERVICE: &str = "app.quickshot.desktop";
pub const API_KEY_ACCOUNT: &str = "api-key";

pub fn mcp_env_account(server_id: &str) -> String {
    format!("mcp-env/{server_id}")
}

pub fn mcp_oauth_account(server_id: &str) -> String {
    format!("mcp-oauth/{server_id}")
}

pub trait SecretStore {
    fn get(&self, account: &str) -> Result<Option<String>, String>;
    fn set(&self, account: &str, secret: &str) -> Result<(), String>;
    fn delete(&self, account: &str) -> Result<(), String>;
}

pub struct OsSecretStore;

impl SecretStore for OsSecretStore {
    fn get(&self, account: &str) -> Result<Option<String>, String> {
        let entry = keyring::Entry::new(SERVICE, account)
            .map_err(|e| format!("資格情報ストアを開けません: {e}"))?;
        match entry.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(format!("資格情報ストアから読めません: {e}")),
        }
    }

    fn set(&self, account: &str, secret: &str) -> Result<(), String> {
        let entry = keyring::Entry::new(SERVICE, account)
            .map_err(|e| format!("資格情報ストアを開けません: {e}"))?;
        entry
            .set_password(secret)
            .map_err(|e| format!("資格情報ストアへ保存できません: {e}"))
    }

    fn delete(&self, account: &str) -> Result<(), String> {
        let entry = keyring::Entry::new(SERVICE, account)
            .map_err(|e| format!("資格情報ストアを開けません: {e}"))?;
        match entry.delete_credential() {
            Ok(()) => Ok(()),
            Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(format!("資格情報ストアから削除できません: {e}")),
        }
    }
}

#[cfg(test)]
#[derive(Default)]
pub struct MemorySecretStore {
    values: Mutex<HashMap<String, String>>,
}

#[cfg(test)]
impl SecretStore for MemorySecretStore {
    fn get(&self, account: &str) -> Result<Option<String>, String> {
        let values = self
            .values
            .lock()
            .map_err(|_| "資格情報ストアのロックに失敗しました".to_string())?;
        Ok(values.get(account).cloned())
    }

    fn set(&self, account: &str, secret: &str) -> Result<(), String> {
        let mut values = self
            .values
            .lock()
            .map_err(|_| "資格情報ストアのロックに失敗しました".to_string())?;
        values.insert(account.to_string(), secret.to_string());
        Ok(())
    }

    fn delete(&self, account: &str) -> Result<(), String> {
        let mut values = self
            .values
            .lock()
            .map_err(|_| "資格情報ストアのロックに失敗しました".to_string())?;
        values.remove(account);
        Ok(())
    }
}

pub fn write_secret(store: &dyn SecretStore, account: &str, secret: &str) -> Result<(), String> {
    if secret.trim().is_empty() {
        store.delete(account)
    } else {
        store.set(account, secret)
    }
}
