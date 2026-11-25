; PHP tags. Based on tree-sitter-php queries/tags.scm. Namespaces are not symbols (they span files).

(interface_declaration
  name: (name) @name) @definition.interface

(trait_declaration
  name: (name) @name) @definition.interface

(enum_declaration
  name: (name) @name) @definition.enum

(class_declaration
  name: (name) @name) @definition.class

(function_definition
  name: (name) @name) @definition.function

(method_declaration
  name: (name) @name) @definition.method

(const_declaration
  (const_element (name) @name)) @definition.constant

; references

(function_call_expression
  function: [
    (name) @name
    (qualified_name (name) @name)
  ]) @reference.call

(scoped_call_expression
  name: (name) @name) @reference.call

(member_call_expression
  name: (name) @name) @reference.call

(nullsafe_member_call_expression
  name: (name) @name) @reference.call

(object_creation_expression
  [
    (name) @name
    (qualified_name (name) @name)
  ]) @reference.class

(class_interface_clause
  [
    (name) @name
    (qualified_name (name) @name)
  ]) @reference.implementation

(base_clause
  [
    (name) @name
    (qualified_name (name) @name)
  ]) @reference.implementation

(named_type
  [
    (name) @name
    (qualified_name (name) @name)
  ]) @reference.type

; imports

(namespace_use_declaration) @import
