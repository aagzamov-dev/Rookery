#![cfg(target_os = "linux")]

use glib::{variant::ToVariant, Variant};

#[test]
fn variant_string_array_supports_mixed_direction_iteration() {
    let values = ["first", "", "café", "last"];
    let variant = Variant::array_from_iter::<String>(values.map(|s| s.to_variant()));
    let mut items = variant.array_iter_str().unwrap();
    assert_eq!(items.next_back(), Some("last"));
    assert_eq!(items.next(), Some("first"));
    assert_eq!(items.nth_back(1), Some(""));
    assert_eq!(items.next(), None);
    assert_eq!(items.next_back(), None);
    assert_eq!(
        variant.array_iter_str().unwrap().collect::<Vec<_>>(),
        values
    );
}
