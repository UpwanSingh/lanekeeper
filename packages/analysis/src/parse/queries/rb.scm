; Ruby tags. Based on tree-sitter-ruby queries/tags.scm (doc-comment predicates and the local-variable
; based bare-identifier call pattern removed).

(method
  name: (_) @name) @definition.method

(singleton_method
  name: (_) @name) @definition.method

(class
  name: [
    (constant) @name
    (scope_resolution name: (_) @name)
  ]) @definition.class

(module
  name: [
    (constant) @name
    (scope_resolution name: (_) @name)
  ]) @definition.module

; references

(call
  receiver: [
    (constant) @name
    (scope_resolution name: (constant) @name)
  ]
  method: (identifier) @_new
  (#eq? @_new "new")) @reference.class

(call
  method: (identifier) @name
  (#not-any-of? @name "new" "require" "require_relative" "load")) @reference.call

(superclass
  [
    (constant) @name
    (scope_resolution name: (constant) @name)
  ]) @reference.implementation

; imports

(call
  method: (identifier) @_req
  arguments: (argument_list . (string))
  (#any-of? @_req "require" "require_relative")) @import
