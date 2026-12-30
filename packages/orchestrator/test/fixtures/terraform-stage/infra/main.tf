# An app's infrastructure as a Terraform folder declares it, with the built-in resource in the place of a
# provider's, so it plans and applies with a real `terraform` and nothing to download.
terraform {
  required_version = "1.17.3"
  backend "local" {}
}

variable "size" {
  type    = string
  default = "small"
}

variable "release" {
  type    = string
  default = "1"
}

variable "password" {
  type      = string
  sensitive = true
}

resource "terraform_data" "database" {
  input = { size = var.size, password = var.password }
}

resource "terraform_data" "web" {
  for_each         = toset(["a::b"])
  triggers_replace = var.release
}

output "url" {
  value = "https://${terraform.workspace}.acme.example"
}

output "database_url" {
  value     = "postgres://app:${var.password}@db"
  sensitive = true
}
