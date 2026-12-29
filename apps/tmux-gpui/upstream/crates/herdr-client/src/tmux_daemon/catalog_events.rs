//! Bounded semantic catalog invalidations. Notifications never carry catalog
//! authority: every accepted invalidation requires a fresh scoped catalog read.
use serde::Deserialize;
const MAX_SEQUENCE: u64 = 9_007_199_254_740_991;
/// Exact, also for a later daemon (#1190): it proves which daemon this is.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct CatalogEventIdentity {
    pub protocol_version: u32,
    pub product_version: String,
    pub instance_id: String,
    pub started_at: String,
    #[serde(default, deserialize_with = "super::optional_string")]
    pub environment_id: Option<String>,
}
#[derive(Debug, thiserror::Error)]
pub enum CatalogEventError {
    #[error("invalid catalog event frame")]
    Frame,
    #[error("catalog notification owner changed")]
    Identity,
    #[error("catalog notification subscription unavailable")]
    Unavailable,
    #[error("catalog notification lane is retired")]
    Retired,
}
#[derive(Debug, PartialEq, Eq)]
pub enum CatalogEventEffect {
    Subscribe {
        after_sequence: u64,
    },
    /// The initial barrier also invalidates to close the read/subscribe race.
    Invalidate,
    /// A resumed lane reached its barrier: every change after the cursor was
    /// replayed (each one invalidating), so the caller's catalog is current.
    Resumed,
    Unchanged,
    /// With the `catalog` grant (card #979): a global catalog change at
    /// `sequence`. A pushed catalog read at or after it replaces the caller's
    /// catalog; until then the catalog is dirty.
    Dirty {
        sequence: u64,
    },
    /// A pushed catalog read from `read_start`; `None` asks for a read.
    Catalog {
        read_start: u64,
        catalog: Option<Box<super::PushedFleet>>,
    },
    /// One session's pushed agent rows.
    Agents(Box<super::PushedAgents>),
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Interest {
    resource: String,
    workspace_name: serde_json::Value,
}
/// Fields this app does not know are a later daemon's, and are ignored (#1190).
#[derive(Deserialize)]
#[serde(tag = "type", rename_all_fields = "camelCase")]
enum Frame {
    #[serde(rename = "hello")]
    Hello {
        daemon: CatalogEventIdentity,
        sessions: Vec<serde_json::Value>,
        #[serde(default)]
        event_sequence: u64,
    },
    #[serde(rename = "resource.changed")]
    Changed {
        sequence: u64,
        workspace_name: serde_json::Value,
        resource: String,
        revision: u64,
        cause_operation_id: serde_json::Value,
    },
    #[serde(rename = "resource.observed")]
    Observed { sequence: u64 },
    #[serde(rename = "resource.interests-ack")]
    Ack {
        interest_revision: u64,
        sequence: u64,
        unavailable_interests: Vec<Interest>,
    },
    #[serde(rename = "snapshot-required")]
    Snapshot {
        after_sequence: u64,
        #[serde(deserialize_with = "required_nullable_sequence")]
        oldest_available_sequence: Option<u64>,
        current_sequence: u64,
        #[serde(rename = "reason")]
        _reason: String,
    },
    #[serde(rename = "pong")]
    Pong,
    #[serde(rename = "fleet.catalog")]
    FleetCatalog {
        read_start: u64,
        #[serde(deserialize_with = "required_nullable_fleet")]
        catalog: Option<super::push_wire::WireFleet>,
    },
    #[serde(rename = "agents.changed")]
    AgentsChanged {
        read_start: u64,
        server: crate::tmux_handoff::ServerScope,
        live_session_id: String,
        workspace_name: String,
        observation: serde_json::Value,
    },
    /// An event of a later daemon. It may stand for any change, so the list
    /// is read again; its place in the journal counts.
    #[serde(untagged, rename_all = "camelCase")]
    Later {
        #[serde(rename = "type", deserialize_with = "later_type")]
        _kind: String,
        #[serde(default)]
        sequence: Option<u64>,
    },
}
/// What a daemon of this version sends. A type here that the lane does not
/// take, or one with the wrong fields, still ends it.
const TODAY: [&str; 25] = [
    "hello",
    "snapshot",
    "sessions.changed",
    "projects.changed",
    "init.output",
    "init.error",
    "pong",
    "action.complete",
    "config.changed",
    "terminals.changed",
    "resource.changed",
    "resource.observed",
    "resource.interests-ack",
    "interaction.receipt",
    "snapshot-required",
    "agent-status.changed",
    "agent.turn-completed",
    "fleet.changed",
    "workspace.promotion-completed",
    "workspace.added",
    "workspace.removed",
    "protocol.error",
    "fleet.catalog",
    "agents.changed",
    "machines.registry",
];
fn later_type<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
    let kind = String::deserialize(deserializer)?;
    (!TODAY.contains(&kind.as_str()))
        .then_some(kind)
        .ok_or_else(|| serde::de::Error::custom("a known type with the wrong fields"))
}
fn required_nullable_fleet<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<super::push_wire::WireFleet>, D::Error> {
    Option::deserialize(deserializer)
}
fn required_nullable_sequence<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<u64>, D::Error> {
    Option::<u64>::deserialize(deserializer)
}
#[derive(PartialEq, Eq)]
enum Phase {
    Hello,
    Barrier,
    Live,
    Retired,
}
pub struct CatalogEvents {
    expected: CatalogEventIdentity,
    phase: Phase,
    sequence: u64,
    /// The daemon pushes fleet changes (registered tmux servers, sessions,
    /// agents), so no fallback refresh is needed. False for a daemon that
    /// offers only the workspace catalog.
    fleet_push: bool,
    /// Subscribes after a cursor kept from an earlier lane on the same daemon.
    resumed: bool,
    /// What the daemon granted on this socket's upgrade (card #979). Pushed
    /// frames are parsed only when granted; otherwise they retire the lane.
    grant: super::PushGrant,
}
impl CatalogEvents {
    /// Expected identity must come from the authenticated discovery owner, never
    /// from this socket's hello or a display/cache record.
    pub fn new(expected: CatalogEventIdentity) -> Self {
        Self {
            expected,
            phase: Phase::Hello,
            sequence: 0,
            fleet_push: false,
            resumed: false,
            grant: super::PushGrant::default(),
        }
    }
    /// This lane's socket was granted `grant` in its upgrade response.
    pub fn granted(self, grant: super::PushGrant) -> Self {
        Self { grant, ..self }
    }
    /// A lane that replays the changes after `after_sequence`, a cursor the
    /// caller's catalog is known to reflect. The daemon answers
    /// `snapshot-required` (an invalidation) when the cursor is outside its
    /// journal; a different daemon fails the hello as for a new lane.
    pub fn resume(expected: CatalogEventIdentity, after_sequence: u64) -> Self {
        Self {
            sequence: after_sequence.min(MAX_SEQUENCE),
            resumed: true,
            ..Self::new(expected)
        }
    }
    /// The last sequence this lane has seen.
    pub fn sequence(&self) -> u64 {
        self.sequence
    }
    pub fn subscription(after_sequence: u64) -> Result<String, CatalogEventError> {
        if after_sequence > MAX_SEQUENCE {
            return Err(CatalogEventError::Frame);
        }
        Ok(
            serde_json::json!({"type":"subscribe", "sessions":[], "interests":[
            {"resource":"workspace-catalog","workspaceName":null},
            {"resource":"fleet-catalog","workspaceName":null}
        ], "legacyEvents":false,"interestRevision":1,"afterSequence":after_sequence})
            .to_string(),
        )
    }
    pub fn ready(&self) -> bool {
        self.phase == Phase::Live
    }
    /// The daemon said who it is, on this lane.
    pub fn greeted(&self) -> bool {
        matches!(self.phase, Phase::Barrier | Phase::Live)
    }
    /// Only a daemon without fleet push needs Home's periodic fallback refresh.
    pub fn needs_fallback(&self) -> bool {
        !self.fleet_push
    }
    pub fn receive(&mut self, bytes: &[u8]) -> Result<CatalogEventEffect, CatalogEventError> {
        if self.phase == Phase::Retired {
            return Err(CatalogEventError::Retired);
        }
        let result = self.apply(bytes);
        if result.is_err() {
            self.phase = Phase::Retired;
        }
        result
    }
    fn apply(&mut self, bytes: &[u8]) -> Result<CatalogEventEffect, CatalogEventError> {
        use CatalogEventEffect::{Invalidate, Unchanged};
        if bytes.len() > 64 * 1024 {
            return Err(CatalogEventError::Frame);
        }
        let frame: Frame = serde_json::from_slice(bytes).map_err(|_| CatalogEventError::Frame)?;
        if self.phase == Phase::Hello {
            let Frame::Hello {
                daemon,
                sessions,
                event_sequence,
            } = frame
            else {
                return Err(CatalogEventError::Frame);
            };
            if daemon != self.expected {
                return Err(CatalogEventError::Identity);
            }
            if sessions.len() > 4096 || event_sequence > MAX_SEQUENCE {
                return Err(CatalogEventError::Frame);
            }
            if !self.resumed {
                self.sequence = event_sequence;
            }
            self.phase = Phase::Barrier;
            return Ok(CatalogEventEffect::Subscribe {
                after_sequence: self.sequence,
            });
        }
        match frame {
            Frame::Hello { .. } => Err(CatalogEventError::Frame),
            Frame::Pong => Ok(Unchanged),
            Frame::Later { sequence, .. } => {
                if let Some(sequence) = sequence {
                    self.advance(sequence, false)?;
                }
                Ok(Invalidate)
            }
            Frame::Observed { sequence } => {
                let (_, gap) = self.advance(sequence, false)?;
                Ok(if gap { Invalidate } else { Unchanged })
            }
            Frame::Changed {
                sequence,
                workspace_name,
                resource,
                revision,
                cause_operation_id,
            } => {
                let catalog = matches!(resource.as_str(), "workspace-catalog" | "fleet-catalog");
                if revision > MAX_SEQUENCE
                    || !(workspace_name.is_null()
                        || workspace_name
                            .as_str()
                            .is_some_and(|v| !v.is_empty() && v.len() <= 1024))
                    || !(cause_operation_id.is_null()
                        || cause_operation_id
                            .as_str()
                            .is_some_and(|v| uuid::Uuid::parse_str(v).is_ok()))
                {
                    return Err(CatalogEventError::Frame);
                }
                let (fresh, gap) = self.advance(sequence, false)?;
                let global = fresh && catalog && workspace_name.is_null();
                Ok(if gap {
                    Invalidate
                } else if global && self.grant.catalog {
                    CatalogEventEffect::Dirty { sequence }
                } else if global {
                    Invalidate
                } else {
                    Unchanged
                })
            }
            Frame::FleetCatalog {
                read_start,
                catalog,
            } => {
                if !self.grant.catalog || read_start > MAX_SEQUENCE {
                    return Err(CatalogEventError::Frame);
                }
                let catalog = match catalog {
                    Some(catalog) => {
                        (catalog.validated().map_err(|_| CatalogEventError::Frame)?).map(Box::new)
                    }
                    None => None,
                };
                Ok(CatalogEventEffect::Catalog {
                    read_start,
                    catalog,
                })
            }
            Frame::AgentsChanged {
                read_start,
                server,
                live_session_id,
                workspace_name,
                observation,
            } => {
                if !self.grant.agents || read_start > MAX_SEQUENCE {
                    return Err(CatalogEventError::Frame);
                }
                let observation = super::agent_observation::pushed_observation(
                    observation,
                    &server,
                    &live_session_id,
                    &workspace_name,
                )
                .map_err(|_| CatalogEventError::Frame)?;
                Ok(CatalogEventEffect::Agents(Box::new(super::PushedAgents {
                    read_start,
                    scope: server,
                    live_session_id,
                    workspace_name,
                    observation,
                })))
            }
            Frame::Ack {
                interest_revision,
                sequence,
                unavailable_interests,
            } => {
                if self.phase != Phase::Barrier
                    || interest_revision != 1
                    || unavailable_interests.len() > 128
                {
                    return Err(CatalogEventError::Frame);
                }
                for interest in &unavailable_interests {
                    if !matches!(
                        interest.resource.as_str(),
                        "workspace-catalog" | "fleet-catalog"
                    ) || !interest.workspace_name.is_null()
                    {
                        return Err(CatalogEventError::Frame);
                    }
                }
                // The workspace catalog is required; fleet push is optional and
                // its absence keeps the fallback refresh.
                if unavailable_interests
                    .iter()
                    .any(|interest| interest.resource != "fleet-catalog")
                {
                    return Err(CatalogEventError::Unavailable);
                }
                self.fleet_push = unavailable_interests.is_empty();
                self.advance(sequence, true)?;
                self.phase = Phase::Live;
                Ok(if self.resumed {
                    CatalogEventEffect::Resumed
                } else {
                    Invalidate
                })
            }
            Frame::Snapshot {
                after_sequence,
                oldest_available_sequence,
                current_sequence,
                ..
            } => {
                if after_sequence > MAX_SEQUENCE
                    || current_sequence > MAX_SEQUENCE
                    || oldest_available_sequence.is_some_and(|s| s == 0 || s > MAX_SEQUENCE)
                {
                    return Err(CatalogEventError::Frame);
                }
                self.sequence = current_sequence;
                Ok(Invalidate)
            }
        }
    }
    fn advance(&mut self, next: u64, allow_zero: bool) -> Result<(bool, bool), CatalogEventError> {
        if next > MAX_SEQUENCE || (!allow_zero && next == 0) {
            return Err(CatalogEventError::Frame);
        }
        if next <= self.sequence {
            return Ok((false, false));
        }
        let gap = next != self.sequence + 1;
        self.sequence = next;
        Ok((true, gap))
    }
}
#[cfg(test)]
#[path = "catalog_events_tests.rs"]
mod tests;
