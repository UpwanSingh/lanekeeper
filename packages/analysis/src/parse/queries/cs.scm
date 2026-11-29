; C# tags. Based on tree-sitter-c-sharp queries/tags.scm. Namespaces are not symbols (they span files).

(class_declaration
  name: (identifier) @name) @definition.class

(struct_declaration
  name: (identifier) @name) @definition.class

(record_declaration
  name: (identifier) @name) @definition.class

(interface_declaration
  name: (identifier) @name) @definition.interface

(enum_declaration
  name: (identifier) @name) @definition.enum

(delegate_declaration
  name: (identifier) @name) @definition.type

(method_declaration
  name: (identifier) @name) @definition.method

(constructor_declaration
  name: (identifier) @name) @definition.method

; references

(invocation_expression
  function: [
    (identifier) @name
    (generic_name (identifier) @name)
    (member_access_expression name: (identifier) @name)
    (member_access_expression name: (generic_name (identifier) @name))
  ]) @reference.call

(object_creation_expression
  type: [
    (identifier) @name
    (generic_name (identifier) @name)
    (qualified_name name: (identifier) @name)
  ]) @reference.class

(base_list
  [
    (identifier) @name
    (generic_name (identifier) @name)
  ]) @reference.implementation

(variable_declaration
  type: [
    (identifier) @name
    (generic_name (identifier) @name)
  ]) @reference.type

(parameter
  type: [
    (identifier) @name
    (generic_name (identifier) @name)
  ]) @reference.type

(method_declaration
  returns: [
    (identifier) @name
    (generic_name (identifier) @name)
  ]) @reference.type

; imports

(using_directive) @import
