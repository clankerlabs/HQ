# An ordinary Terraform folder: nothing in it is HQ's.
terraform {
  backend "s3" {
    bucket = "acme-terraform-state"
    key    = "shop.tfstate"
    region = "eu-central-1"
  }
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

provider "aws" {
  region = "eu-central-1"
}

variable "database_size" {
  type    = string
  default = "db.t4g.micro"
}

variable "database_password" {
  type      = string
  sensitive = true
}

resource "aws_s3_bucket" "uploads" {
  bucket = "acme-shop-uploads-${terraform.workspace}"
}

resource "aws_db_instance" "main" {
  identifier          = "acme-shop-${terraform.workspace}"
  engine              = "postgres"
  instance_class      = var.database_size
  allocated_storage   = 20
  db_name             = "shop"
  username            = "shop"
  password            = var.database_password
  skip_final_snapshot = terraform.workspace != "production"
}

output "uploads" {
  value = aws_s3_bucket.uploads.bucket
}

output "database_url" {
  value     = "postgres://shop:${var.database_password}@${aws_db_instance.main.endpoint}/shop"
  sensitive = true
}
