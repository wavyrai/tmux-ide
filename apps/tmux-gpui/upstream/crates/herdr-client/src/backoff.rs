//! The jitter every reconnect wait uses: windows and machines that lost one
//! link together must not try it again at the same moment.
use std::time::Duration;

/// A point in the upper half of `ceiling`, picked by `r` in [0, 1]: 50 % of it
/// at 0, all of it at 1. Never over the ceiling.
pub fn jittered(ceiling: Duration, r: f64) -> Duration {
    let r = if r.is_finite() {
        r.clamp(0.0, 1.0)
    } else {
        0.0
    };
    let half = ceiling / 2;
    half + half.mul_f64(r)
}
/// [`jittered`] at a random point.
pub fn spread(ceiling: Duration) -> Duration {
    jittered(ceiling, random())
}
/// `first` doubled once for every try after the first, up to `cap`: the
/// ceiling of the wait after `failed` failed tries (0 is the first).
pub fn ceiling(first: Duration, failed: u32, cap: Duration) -> Duration {
    first
        .saturating_mul(1u32.checked_shl(failed.min(16)).unwrap_or(u32::MAX))
        .min(cap)
}
/// A random number in [0, 1] from a v4 UUID's first 48 bits, all random.
pub fn random() -> f64 {
    let bytes = uuid::Uuid::new_v4().into_bytes();
    let value = bytes[..6]
        .iter()
        .fold(0u64, |value, byte| (value << 8) | u64::from(*byte));
    value as f64 / ((1u64 << 48) - 1) as f64
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn waits_double_to_the_cap_and_jitter_stays_in_the_upper_half() {
        let (first, cap) = (Duration::from_millis(250), Duration::from_secs(30));
        assert_eq!(ceiling(first, 0, cap), first);
        assert_eq!(ceiling(first, 3, cap), Duration::from_secs(2));
        assert_eq!(ceiling(first, 7, cap), cap);
        assert_eq!(ceiling(first, u32::MAX, cap), cap);
        for (r, percent) in [(-1.0, 50), (0.0, 50), (0.5, 75), (1.0, 100), (9.0, 100)] {
            assert_eq!(jittered(cap, r), cap * percent / 100, "{r}");
        }
        assert_eq!(jittered(cap, f64::NAN), cap / 2);
        assert!((0..256).all(|_| (0.0..=1.0).contains(&random())));
    }
}
