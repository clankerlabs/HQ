# The server of `.hq/hosts/terraform.yml`, as an ordinary Terraform folder: HQ needs only the output at the end.
terraform {
  required_providers {
    hcloud = {
      source  = "hetznercloud/hcloud"
      version = "~> 1.50"
    }
  }
}

variable "ssh_public_key" {
  type        = string
  description = "The key that logs in to the server. HQ fills it in when it applies this folder."
}

resource "hcloud_ssh_key" "hq" {
  name       = "acme-terraform"
  public_key = var.ssh_public_key
}

resource "hcloud_firewall" "dev" {
  name = "acme-terraform"

  dynamic "rule" {
    for_each = ["22", "80", "443"]
    content {
      direction  = "in"
      protocol   = "tcp"
      port       = rule.value
      source_ips = ["0.0.0.0/0", "::/0"]
    }
  }
}

resource "hcloud_server" "dev" {
  name         = "acme-terraform"
  image        = "ubuntu-24.04"
  server_type  = "cpx32"
  location     = "hel1"
  ssh_keys     = [hcloud_ssh_key.hq.id]
  firewall_ids = [hcloud_firewall.dev.id]
}

output "server_ip" {
  value = hcloud_server.dev.ipv4_address
}
