#!/bin/sh
# Record the image document ID in the sandbox's private home.
printf '%s\n' "$1" >> "$HOME/images.log"
