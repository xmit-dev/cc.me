//! Issue short-lived camera and screen-sharing credentials for the same-origin LiveKit SFU.
use super::{Engine, URL_SAFE_NO_PAD, Value, json};
use ring::hmac;
use std::time::{SystemTime, UNIX_EPOCH};
use uuid::Uuid;

pub(super) struct Broker {
    issuer: String,
    secret: hmac::Key,
}

impl Broker {
    pub fn configured() -> Option<Self> {
        let issuer = std::env::var("ROOMS_VIDEO_API_KEY").ok();
        let secret = std::env::var("ROOMS_VIDEO_API_SECRET").ok();
        if issuer.is_none() && secret.is_none() {
            return None;
        }
        let issuer = issuer
            .filter(|s| !s.is_empty())
            .expect("ROOMS_VIDEO_API_KEY required");
        let secret = secret
            .filter(|s| s.len() >= 32)
            .expect("ROOMS_VIDEO_API_SECRET must be at least 32 bytes");
        Some(Self {
            issuer,
            secret: hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes()),
        })
    }

    pub fn ticket(&self, room: &str, epoch: Option<Uuid>, identity: Uuid, preview: bool) -> Value {
        let namespace = match epoch {
            Some(epoch) => format!("{room}/{epoch}"),
            None => room.to_owned(),
        };
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        let subject = if preview {
            format!("preview-{identity}")
        } else {
            identity.to_string()
        };
        let mut grant = json!({"roomJoin": true, "room": namespace, "canPublish": !preview,
                               "canSubscribe": true, "canPublishData": false});
        if !preview {
            grant["canPublishSources"] = json!(["camera", "screen_share", "screen_share_audio"]);
        }
        let claims = json!({
            "iss": self.issuer, "sub": subject, "nbf": now.saturating_sub(5), "exp": now + 120,
            "video": grant
        });
        let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"HS256","typ":"JWT"}"#);
        let unsigned = format!("{header}.{}", URL_SAFE_NO_PAD.encode(claims.to_string()));
        let signature =
            URL_SAFE_NO_PAD.encode(hmac::sign(&self.secret, unsigned.as_bytes()).as_ref());
        json!({"identity":identity,"token":format!("{unsigned}.{signature}")})
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ticket_is_scoped_to_its_participant_and_admission_epoch() {
        let broker = Broker {
            issuer: "rooms".to_owned(),
            secret: hmac::Key::new(hmac::HMAC_SHA256, &[7; 32]),
        };
        let identity = Uuid::new_v4();
        let claims = |epoch, preview| {
            let ticket = broker.ticket("derived-id", epoch, identity, preview);
            let token = ticket["token"].as_str().unwrap();
            let (unsigned, signature) = token.rsplit_once('.').unwrap();
            hmac::verify(
                &broker.secret,
                unsigned.as_bytes(),
                &URL_SAFE_NO_PAD.decode(signature).unwrap(),
            )
            .unwrap();
            let (_, payload) = unsigned.split_once('.').unwrap();
            serde_json::from_slice::<Value>(&URL_SAFE_NO_PAD.decode(payload).unwrap()).unwrap()
        };
        let open = claims(None, false);
        assert_eq!(open["video"]["room"], "derived-id");
        assert_eq!(open["sub"], identity.to_string());
        let preview = claims(None, true);
        assert_ne!(preview["sub"], open["sub"]);
        assert_eq!(preview["video"]["room"], open["video"]["room"]);
        assert_eq!(preview["video"]["canPublish"], false);
        assert!(preview["video"].get("canPublishSources").is_none());
        assert_eq!(
            open["video"]["canPublishSources"],
            json!(["camera", "screen_share", "screen_share_audio"])
        );
        assert_eq!(open["video"]["canPublishData"], false);
        assert!(open["exp"].as_u64().unwrap() - open["nbf"].as_u64().unwrap() <= 125);
        let old = claims(Some(Uuid::new_v4()), false);
        let new = claims(Some(Uuid::new_v4()), false);
        assert_ne!(old["video"]["room"], new["video"]["room"]);
        assert_ne!(open["video"]["room"], new["video"]["room"]);
    }
}
