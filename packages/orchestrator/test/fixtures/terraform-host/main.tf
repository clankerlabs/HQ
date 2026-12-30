# A host's server as a Terraform folder declares it, with the built-in resource in the server's place, so the
# folder plans and applies with a real `terraform` and no provider to download.
variable "ssh_public_key" {
  type    = string
  default = "the owner's own"
}

variable "address" {
  type    = string
  default = "198.51.100.7"
}

variable "size" {
  type    = string
  default = "small"
}

resource "terraform_data" "server" {
  input            = { key = var.ssh_public_key, address = var.address }
  triggers_replace = var.size
}

output "address" {
  value = terraform_data.server.output.address
}

output "admin_password" {
  value     = "sensitive-LEAK-CANARY"
  sensitive = true
}

output "both" {
  value = [var.address, "198.51.100.8"]
}

# Several servers of one folder, each by its host's name; one is not made yet.
output "servers" {
  value = { eu = terraform_data.server.output.address, us = "198.51.100.9", later = null }
}

output "pool" {
  value = { size = 5, tls = true }
}
