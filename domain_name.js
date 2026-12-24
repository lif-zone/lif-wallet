// domain_name.js - the rule of a LIF domain name (dns/NAME)

// a domain name: [a-z0-9-], no '-' at the beginning or the end, no '--'
export const domain_name_valid = name=>/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name);
