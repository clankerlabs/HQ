#!/usr/bin/env python3
"""The `mock-cloud` CI job's helper: seed, shim and inspect a MOCK AWS (moto).

No account and no credential: the endpoint is the mock on this runner
(AWS_ENDPOINT_URL, AWS_CA_BUNDLE). Three subcommands:

  seed      create a hosted zone; print "<zone id> <an image parameter the mock holds> <an image id>"
  nopolicy  delete the state buckets' policies (the mock evaluates the TLS-only
            policy the state bootstrap writes as a denial; a real account does not)
  check     print what the mock holds and assert it: EXPECT=present | gone;
            SHAPE=custom for the owner's-own-DNS-module host (nothing declared for the host itself);
            RECORDS="a,b" asserts exactly those A record names (the per-developer program);
            ZONES="eu.x,us.x" asserts several hosts of one fleet: one instance, one static
            address, one firewall and one wildcard record per zone, each record at its own
            host's address and no two hosts sharing anything
"""
import os
import sys

import boto3

KW = dict(
    region_name="us-east-1",
    endpoint_url=os.environ["AWS_ENDPOINT_URL"],
    verify=os.environ["AWS_CA_BUNDLE"],
)


def seed():
    zone = boto3.client("route53", **KW).create_hosted_zone(
        Name="mock.example", CallerReference="ci"
    )["HostedZone"]["Id"].split("/")[-1]
    params = boto3.client("ssm", **KW).get_parameters_by_path(
        Path="/aws/service/ami-amazon-linux-latest"
    )["Parameters"]
    if not params:
        sys.exit("the mock holds no public image parameter")
    image = boto3.client("ec2", **KW).describe_images(Owners=["099720109477"])["Images"][0]["ImageId"]
    print(zone, params[0]["Name"], image)


def nopolicy():
    s3 = boto3.client("s3", **KW)
    for b in s3.list_buckets()["Buckets"]:
        try:
            s3.delete_bucket_policy(Bucket=b["Name"])
            print("policy removed:", b["Name"])
        except Exception as e:  # noqa: BLE001 - a bucket without a policy is fine
            print("no policy on", b["Name"], type(e).__name__)


def check():
    ec2 = boto3.client("ec2", **KW)
    inst = [
        i
        for r in ec2.describe_instances()["Reservations"]
        for i in r["Instances"]
        if i["State"]["Name"] != "terminated"
    ]
    print("instances:", [(i["InstanceType"], i["ImageId"], i.get("KeyName"), i["MetadataOptions"].get("HttpTokens")) for i in inst])
    volumes = [(v["Size"], v["VolumeType"], v["Encrypted"]) for v in ec2.describe_volumes()["Volumes"]]
    print("volumes:", volumes)
    keys = [k["KeyName"] for k in ec2.describe_key_pairs()["KeyPairs"]]
    print("key pairs:", keys)
    groups = {
        g["GroupName"]: sorted(
            (p["IpProtocol"], p.get("FromPort"), p.get("ToPort")) for p in g["IpPermissions"]
        )
        for g in ec2.describe_security_groups()["SecurityGroups"]
        if g["GroupName"] != "default"
    }
    print("security groups:", groups)
    addrs = [(a["PublicIp"], a.get("InstanceId")) for a in ec2.describe_addresses()["Addresses"]]
    print("addresses:", addrs)
    r53 = boto3.client("route53", **KW)
    zone = r53.list_hosted_zones()["HostedZones"][0]["Id"]
    recs = [
        (r["Name"], [x["Value"] for x in r.get("ResourceRecords", [])])
        for r in r53.list_resource_record_sets(HostedZoneId=zone)["ResourceRecordSets"]
        if r["Type"] == "A"
    ]
    print("A records:", recs)

    wanted = os.environ.get("RECORDS")
    if wanted is not None:
        got = sorted(n.rstrip(".") for n, _ in recs)
        assert got == sorted(x for x in wanted.split(",") if x), f"the developer's records: {got}"
        print("records: ok")
        return
    zones = [z for z in os.environ.get("ZONES", "").split(",") if z]
    if zones:
        n = len(zones)
        assert len(inst) == n, f"{n} instances, one per host: {len(inst)}"
        assert len(addrs) == n and len({a[0] for a in addrs}) == n, f"{n} different static addresses: {addrs}"
        assert sorted(a[1] for a in addrs) == sorted(i["InstanceId"] for i in inst), "each address is on its own instance"
        assert len(groups) == n, f"one firewall per host: {sorted(groups)}"
        for name, rules in groups.items():
            assert rules == [("icmp", -1, -1), ("tcp", 22, 22), ("tcp", 80, 80), ("tcp", 443, 443)], f"{name}: the spec's firewall lines and nothing else: {rules}"
        assert len(keys) == n, f"one key pair per host: {keys}"
        by_name = {n_.replace("\\052", "*").rstrip("."): v for n_, v in recs}
        assert sorted(by_name) == sorted(f"*.{z}" for z in zones), f"one wildcard per zone and nothing else: {sorted(by_name)}"
        assert sorted(v[0] for v in by_name.values()) == sorted(a[0] for a in addrs), f"each wildcard at a host's own address: {by_name} vs {addrs}"
        print(f"{n} hosts present: ok")
        return
    if os.environ.get("EXPECT", "present") == "gone":
        assert not inst and not addrs and not keys and not groups and not recs, "something outlived host down"
        print("gone: ok")
        return
    if os.environ.get("SHAPE") == "custom":
        # A module that writes names only, on a server the engine does not own: the host's program
        # declares no cloud resource at all, and its per-name module keeps no record for the host itself.
        assert not inst and not addrs and not keys and not groups and not recs, f"the host's program declares nothing here: {inst} {addrs} {keys} {groups} {recs}"
        print("present (custom): ok")
        return
    assert len(inst) == 1, "one instance"
    assert inst[0]["MetadataOptions"].get("HttpTokens") == "required", "metadata answers session tokens only"
    assert volumes == [(80, "gp3", True)], "an encrypted gp3 root volume"
    assert len(addrs) == 1 and addrs[0][1] == inst[0]["InstanceId"], "one static address, on the instance"
    rules = next(iter(groups.values()))
    assert rules == [("icmp", -1, -1), ("tcp", 22, 22), ("tcp", 80, 80), ("tcp", 443, 443)], f"the spec's firewall lines and nothing else: {rules}"
    assert len(recs) == 1 and recs[0][0] in ("\\052.mock.example.", "*.mock.example.") and recs[0][1] == [addrs[0][0]], f"one wildcard record at the address: {recs}"
    print("present: ok")


if __name__ == "__main__":
    {"seed": seed, "nopolicy": nopolicy, "check": check}[sys.argv[1]]()
