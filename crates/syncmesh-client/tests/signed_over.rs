use std::collections::BTreeMap;
use syncmesh_client::grants::GrantRegistry;
use syncmesh_core::Identity;
use syncmesh_core::event::PartitionKey;
use syncmesh_core::grant::{GrantRequest, issue_grant, join_grant, merge_grant_wires, split_grant};

/// The wire a relay's cache holds when parts of two accounts' grants for one phone met in it:
/// every reader takes the account of the newest record, as `signed-over.test.ts` has it (D54).
#[test]
fn a_merged_wire_of_two_accounts_reads_as_the_newest_ones() {
    let issuer = Identity::from_seed(&[1; 32]);
    let phone = Identity::from_seed(&[2; 32]);
    let mint = |account: &str, partition: &str, role: &str, at: i64| {
        issue_grant(
            &issuer,
            &GrantRequest {
                account: account.to_owned(),
                device: phone.peer_id().clone(),
                role: Some(role.to_owned()),
                partitions: vec![PartitionKey::parse(partition).unwrap()],
                claims: BTreeMap::new(),
                keys: Vec::new(),
                valid_for_ms: 3_600_000,
                now_ms: at,
            },
        )
    };
    let old = split_grant(&mint("alice", "organization:acme", "admin", 1_000)).unwrap();
    let next = mint("bob", "organization:globex", "member", 5_000);
    let cached = merge_grant_wires(&join_grant([&old[1]].into_iter()), &next).unwrap();
    let mut registry = GrantRegistry::new(issuer.peer_id().clone());
    let held = registry.register(&cached, 6_000).unwrap();
    assert_eq!(held.account, "bob");
    let globex = PartitionKey::parse("organization:globex").unwrap();
    assert_eq!(held.partitions, vec![globex]);
}
